/**
 * The customers tools for an MCP server (`@baseworks/mcp`), over the same typed client the CLI uses:
 * a tool is a thin wrapper over customers-service's `/api`, so it can never do what the API would
 * refuse. `permission` is the name the service registered with org-service (`customer.read`,
 * `customer.write`), used to hide a tool from somebody who may not use it.
 *
 *   import { customersTools } from '@baseworks/customers/mcp'
 *   composeTools(customersTools())
 *   // ctx.clients.customers is a CustomersClient built from the realm token
 *
 * Not offered, on purpose: locking and unlocking fields (a person's decision), archiving and restoring.
 */
import { z } from 'zod'
import { defineTool, withPaging, PAGE_DEFAULT_LIMIT, type McpTool } from '@baseworks/mcp'
import type { CustomersClient } from './client.js'
import { CUSTOMER_KINDS, CUSTOMER_ROLES } from './events.js'

/** What `ctx.clients` must hold for these tools. */
export interface CustomersMcpClients { customers: CustomersClient }

const Address = z.object({
  line1: z.string().optional(), line2: z.string().optional(), city: z.string().optional(),
  state: z.string().optional(), postal_code: z.string().optional(), country: z.string().optional(),
}).describe('Postal address; every part optional.')

const AddressPatch = z.object({
  line1: z.string().nullable().optional(), line2: z.string().nullable().optional(), city: z.string().nullable().optional(),
  state: z.string().nullable().optional(), postal_code: z.string().nullable().optional(), country: z.string().nullable().optional(),
}).describe('Postal address changes: a part you send is set, a part you send as null is cleared, a part you leave out stays as it is.')

const fields = {
  name: z.string().min(1).describe('The name of the company, or the full name of the person.'),
  kind: z.enum(CUSTOMER_KINDS).describe('`company` (default) or `person`.'),
  roles: z.array(z.enum(CUSTOMER_ROLES)).min(1).describe('What the party is to the organization: customer, supplier, employee, partner. Default [customer].'),
  website: z.string().max(300).describe('Their website, as typed ("acme.com" is fine).'),
  external_id: z.string().min(1).describe('The id of this party in the organization\'s own system. Unique: no two records share one.'),
  email: z.string().email(),
  phone: z.string(),
  tax_id: z.string().describe('Tax or VAT number.'),
  currency: z.string().length(3).describe('ISO 4217 code, e.g. EUR, USD, TRY.'),
  address: Address,
  metadata: z.record(z.unknown()).describe('Free-form key/values. On update they are merged into what is there.'),
}

export function customersTools(): McpTool<CustomersMcpClients>[] {
  return [
    defineTool<CustomersMcpClients, z.ZodObject<{
      q: z.ZodOptional<z.ZodString>; kind: z.ZodOptional<z.ZodEnum<['company', 'person']>>; role: z.ZodOptional<z.ZodEnum<['customer', 'supplier', 'employee', 'partner']>>
      tax_id: z.ZodOptional<z.ZodString>; external_id: z.ZodOptional<z.ZodString>; limit: z.ZodOptional<z.ZodNumber>; cursor: z.ZodOptional<z.ZodString>
    }>>({
      name: 'customers_list',
      title: 'List or search customers',
      description:
        'Lists the organization\'s customer directory (customers, suppliers, employees, partners: companies and people), newest first, or searches it. ' +
        'Use it first whenever you need to find somebody: `q` matches name, email, website, tax id and external id, so search before creating to avoid a duplicate. ' +
        'Narrow with `kind`, `role` or an exact `tax_id` or `external_id`. Returns `{ customers, next }`. Paged: at most `limit` (default 100, max 500); when `next` is not null there is more: call again with the same filters and `cursor: next`. `next_cursor` is the deprecated name of `next`. ' +
        'Read only. Archived records are not listed.',
      input: z.object(withPaging(z, {
        q: fields.name.optional().describe('Text to look for in name, email, website, tax id or external id.'),
        kind: fields.kind.optional(),
        role: z.enum(CUSTOMER_ROLES).optional().describe('Only records that have this role.'),
        tax_id: fields.tax_id.optional().describe('An exact tax or VAT number.'),
        external_id: fields.external_id.optional().describe('An exact external id: returns that one record (or none).'),
      })),
      access: 'read',
      permission: 'customer.read',
      async run(ctx, a) {
        if (a.external_id) {
          const found = await ctx.clients.customers.getByExternalId(a.external_id).catch((e: { status?: number }) => (e.status === 404 ? null : Promise.reject(e)))
          return { customers: found ? [found] : [], next: null, next_cursor: null }
        }
        const res = await ctx.clients.customers.page({
          limit: a.limit ?? PAGE_DEFAULT_LIMIT,
          ...(a.q ? { q: a.q } : {}), ...(a.kind ? { kind: a.kind } : {}), ...(a.role ? { role: a.role } : {}),
          ...(a.tax_id ? { tax_id: a.tax_id } : {}), ...(a.cursor ? { cursor: a.cursor } : {}),
        })
        return { customers: res.customers, next: res.next_cursor, next_cursor: res.next_cursor }
      },
    }),

    defineTool({
      name: 'customers_get',
      title: 'Get one customer',
      description:
        'Returns one record in full: name, kind, roles, contact details, tax id, address, metadata, and which fields a person has locked. ' +
        '`ref` is the record\'s id, its short id, or its external id. Use it when you already know who you want; to find somebody, use customers_list. ' +
        'Fails with `not_found` if there is no such record. Read only.',
      input: z.object({ ref: z.string().min(1).describe('The record\'s id, short id or external id.') }),
      access: 'read',
      permission: 'customer.read',
      run: async (ctx: { clients: CustomersMcpClients }, a: { ref: string }) => ({ customer: await ctx.clients.customers.get(a.ref) }),
    }),

    defineTool({
      name: 'customers_create',
      title: 'Create a customer',
      description:
        'Adds a company or a person to the directory and returns the new record. WRITES. ' +
        'Search with customers_list first: nothing here prevents two records with the same name. A duplicate `external_id` is refused with `external_id_taken`. ' +
        'Only `name` is required; give `kind: "person"` for an individual (default is a company). ' +
        'It is recorded as you, the agent acting for the person who connected you.',
      input: z.object({
        name: fields.name, kind: fields.kind.optional(), roles: fields.roles.optional(), website: fields.website.optional(), external_id: fields.external_id.optional(),
        email: fields.email.optional(), phone: fields.phone.optional(), tax_id: fields.tax_id.optional(), currency: fields.currency.optional(),
        address: fields.address.optional(), metadata: fields.metadata.optional(),
      }),
      access: 'write',
      permission: 'customer.write',
      run: async (ctx: { clients: CustomersMcpClients }, a: Record<string, unknown>) => ({ customer: await ctx.clients.customers.create(a as never) }),
    }),

    defineTool({
      name: 'customers_update',
      title: 'Update a customer',
      description:
        'Changes fields of an existing record and returns it, with `skipped_fields`. WRITES. Send only what should change; `metadata` is merged and address parts are merged, everything else is replaced. ' +
        'Send `null` to clear website, email, phone, tax_id, external_id, an address part or the whole address (name and kind cannot be cleared); a cleared external_id can be used by another record. ' +
        'A field a person has locked is left as it is and named in `skipped_fields`: tell the user, and do not try to work around it. ' +
        'Locking or unlocking fields is not available to you: that is for a person. `ref` is the id, short id or external id.',
      input: z.object({
        ref: z.string().min(1).describe('The record\'s id, short id or external id.'),
        name: fields.name.optional(), kind: fields.kind.optional(), roles: fields.roles.optional(), website: fields.website.nullable().optional(), external_id: fields.external_id.nullable().optional(),
        email: fields.email.nullable().optional(), phone: fields.phone.nullable().optional(), tax_id: fields.tax_id.nullable().optional(), currency: fields.currency.optional(),
        address: AddressPatch.nullable().optional(), metadata: fields.metadata.optional(),
      }),
      access: 'write',
      permission: 'customer.write',
      async run(ctx: { clients: CustomersMcpClients }, a: { ref: string } & Record<string, unknown>) {
        const { ref, ...patch } = a
        if (Object.keys(patch).length === 0) throw Object.assign(new Error('Send at least one field to change'), { code: 'nothing_to_update', status: 400 })
        return ctx.clients.customers.updateWithResult(ref, patch as never)
      },
    }),

    defineTool({
      name: 'customers_changes',
      title: 'What changed in the directory',
      description:
        'Lists what happened in the directory after a point: each change says which record changed, what kind of event it was (created, updated, archived, restored), who did it (a person, an agent, a key or a service) and when. ' +
        'It does not say what the record is now: read the record with customers_get. Use it to catch up on what has changed since you last looked: keep the returned `cursor` and pass it as `after` next time (leave it out to start from the beginning). ' +
        '`entity: "link"` reads the links between people and companies instead of the records. Read only.',
      input: z.object({
        after: z.string().optional().describe('The `cursor` of an earlier answer; omit to start from the beginning.'),
        limit: z.number().int().min(1).max(500).optional().describe('At most this many changes (default 100).'),
        entity: z.enum(['customer', 'link']).optional().describe('`customer` (default) or `link`.'),
      }),
      access: 'read',
      permission: 'customer.read',
      run: async (ctx: { clients: CustomersMcpClients }, a: { after?: string; limit?: number; entity?: 'customer' | 'link' }) =>
        ctx.clients.customers.changes({ ...(a.after ? { after: a.after } : {}), ...(a.limit ? { limit: a.limit } : {}), ...(a.entity ? { entity: a.entity } : {}) }),
    }),
  ]
}
