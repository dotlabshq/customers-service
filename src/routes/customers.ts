import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import { CUSTOMER_KINDS, CUSTOMER_ROLES, LOCKABLE_FIELDS } from '@baseworks/customers/events'
import { isSession } from '@baseworks/auth/principal'
import { requireOrg } from '@baseworks/org/hono'
import { auditOf, requireAuth } from '../lib/auth.js'
import { permit, type OrgAccess } from '../lib/org.js'
import { alwaysReady, type Readiness } from '../lib/ready.js'
import { StoreError, type Store } from '../store.js'

const AddressSchema = z.object({
  line1: z.string().optional(),
  line2: z.string().optional(),
  city: z.string().optional(),
  state: z.string().optional(),
  postal_code: z.string().optional(),
  country: z.string().optional(),
})

const Kind = z.enum(CUSTOMER_KINDS)
const Roles = z.array(z.enum(CUSTOMER_ROLES)).min(1)
const Fields = z.array(z.enum(LOCKABLE_FIELDS))
// Not `.url()`: people type `acme.com`, and that is what is kept.
const Website = z.string().max(300)

const CreateSchema = z.object({
  name: z.string().min(1),
  kind: Kind.optional(),
  roles: Roles.optional(),
  website: Website.optional(),
  external_id: z.string().min(1).optional(),
  email: z.string().email().optional(),
  phone: z.string().optional(),
  tax_id: z.string().optional(),
  currency: z.string().length(3).optional(),
  address: AddressSchema.optional(),
  metadata: z.record(z.unknown()).optional(),
})

// In an update an address part, or the whole address, may be `null`: that clears it (parts not sent stay).
const AddressPatchSchema = z.object({
  line1: z.string().nullable().optional(),
  line2: z.string().nullable().optional(),
  city: z.string().nullable().optional(),
  state: z.string().nullable().optional(),
  postal_code: z.string().nullable().optional(),
  country: z.string().nullable().optional(),
})

// `null` clears website, email, phone, tax_id, external_id and the address; name and kind cannot be cleared.
const UpdateSchema = z.object({
  name: z.string().min(1).optional(),
  kind: Kind.optional(),
  roles: Roles.optional(),
  website: Website.nullable().optional(),
  lock: Fields.optional(),
  unlock: Fields.optional(),
  external_id: z.string().min(1).nullable().optional(),
  email: z.string().email().nullable().optional(),
  phone: z.string().nullable().optional(),
  tax_id: z.string().nullable().optional(),
  currency: z.string().length(3).optional(),
  address: AddressPatchSchema.nullable().optional(),
  metadata: z.record(z.unknown()).optional(),
}).refine((d) => Object.keys(d).length > 0, { message: 'Provide at least one field' })

/**
 * The wire is snake_case (ADR-043). Until 0.6.0 this service spoke camelCase,
 * and callers that still do are read the way they meant: the old names of the
 * four fields that changed are renamed on the way in. Answers are snake_case
 * only. To be removed once no caller sends them.
 */
const OLD_NAMES: Record<string, string> = { externalId: 'external_id', taxId: 'tax_id', postalCode: 'postal_code' }
function renamed(body: unknown): unknown {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    const key = OLD_NAMES[k] ?? k
    if (key in out && key !== k) continue // the new name wins when both are sent
    out[key] = key === 'address' ? renamed(v)
      : (key === 'lock' || key === 'unlock') && Array.isArray(v) ? v.map((f) => (f === 'taxId' ? 'tax_id' : f))
      : v
  }
  return out
}
const body = <T extends z.ZodTypeAny>(schema: T) => zValidator('json', z.preprocess(renamed, schema) as unknown as T)

function fail(err: unknown): never {
  if (err instanceof StoreError) throw err
  throw new StoreError(500, 'internal', (err as Error).message)
}

/**
 * customers-service routes. They are the API: app.ts mounts them under `/api`,
 * and a gateway publishes that at `/v1/customers` by replacing the prefix
 * (workspace ADR 0003), so the service never encodes where it is published.
 *
 * Every request is:
 *   1. authenticated (identity JWT → user_id), then
 *   2. bound to an org via `X-Org-Id`, whose membership is verified against
 *      org-service by forwarding the caller's token. The org id is the
 *      foldbase tenant. Then
 *   3. allowed or refused by permission: org-service says which of this
 *      service's actions the person may do there, and the route names the one
 *      it needs. No role is named here.
 */
export function customersRouter(store: Store, orgBaseUrl: string, org: OrgAccess, ready: Readiness = alwaysReady('customers-service')) {
  const app = new Hono()
  // Every route here reads or writes foldbase: until the projections are registered, 503 not_ready (never a 500).
  app.use('*', ready.gate())
  app.use('*', requireAuth)

  // Which org this request is for: `X-Org-Id` resolved through the PDP to
  // the canonical id, membership checked, a narrowed token held to its org.
  // The same middleware every service in the realm uses (@baseworks/org/hono);
  // what it stores as `org_id` is the storage tenant.
  app.use('*', requireOrg({ base_url: orgBaseUrl }))

  const orgOf = (c: { get: (k: string) => unknown }) => c.get('org_id') as string

  app.get('/customers', permit(org, 'customer.read'), async (c) => {
    const orgId = orgOf(c)
    const externalId = c.req.query('external_id')
    if (externalId) {
      const customer = await store.getByExternalId(orgId, externalId)
      if (!customer) return c.json({ error: 'not_found', message: 'Customer not found' }, 404)
      return c.json({ customer })
    }
    const limit = Math.min(parseInt(c.req.query('limit') ?? '50', 10) || 50, 500)
    const offset = parseInt(c.req.query('offset') ?? '0', 10) || 0
    const kind = Kind.safeParse(c.req.query('kind'))
    const role = z.enum(CUSTOMER_ROLES).safeParse(c.req.query('role'))
    if (c.req.query('kind') && !kind.success) return c.json({ error: 'invalid_kind', message: `kind is one of ${CUSTOMER_KINDS.join(', ')}` }, 400)
    if (c.req.query('role') && !role.success) return c.json({ error: 'invalid_role', message: `role is one of ${CUSTOMER_ROLES.join(', ')}` }, 400)
    const taxId = c.req.query('tax_id')
    const ids = c.req.query('ids')
    if (ids !== undefined) {
      const list = [...new Set(ids.split(',').map((s) => s.trim()).filter(Boolean))]
      if (list.length > 100) return c.json({ error: 'too_many_ids', message: 'At most 100 ids in one request' }, 400)
      return c.json({ customers: await store.getMany(orgId, list) })
    }
    const cursor = c.req.query('cursor')
    const q = c.req.query('q')
    const page = await store.listCustomers(orgId, {
      limit, offset,
      ...(cursor ? { cursor } : {}),
      ...(q ? { q } : {}),
      ...(kind.success ? { kind: kind.data } : {}),
      ...(role.success ? { role: role.data } : {}),
      ...(taxId ? { tax_id: taxId } : {}),
    }).catch(fail)
    return c.json(page)
  })

  // What changed, for a service that keeps something in step with the
  // directory. It says which records to read again, not what they are now.
  app.get('/changes', permit(org, 'customer.read'), async (c) => {
    const raw = c.req.query('after')
    const after = raw === undefined || raw === '' ? 0 : Number(raw)
    if (!Number.isInteger(after) || after < 0) return c.json({ error: 'invalid_cursor', message: 'after is a cursor this feed gave' }, 400)
    const entity = c.req.query('entity')
    if (entity !== undefined && entity !== 'customer' && entity !== 'link') {
      return c.json({ error: 'invalid_entity', message: 'entity is customer or link' }, 400)
    }
    const limit = Math.min(parseInt(c.req.query('limit') ?? '100', 10) || 100, 500)
    return c.json(await store.listChanges(orgOf(c), { after, limit, ...(entity ? { entity } : {}) }))
  })

  app.get('/customers/:ref', permit(org, 'customer.read'), async (c) => {
    const customer = await store.getCustomer(orgOf(c), c.req.param('ref'))
    if (!customer) return c.json({ error: 'not_found', message: 'Customer not found' }, 404)
    return c.json({ customer })
  })

  app.post('/customers', permit(org, 'customer.write'), body(CreateSchema), async (c) => {
    const customer = await store.createCustomer(orgOf(c), c.req.valid('json'), auditOf(c, { org_id: orgOf(c) })).catch(fail)
    return c.json({ customer }, 201)
  })

  app.patch('/customers/:ref', permit(org, 'customer.write'), body(UpdateSchema), async (c) => {
    const patch = c.req.valid('json')
    // A lock is a person saying "leave this as I set it". Only a person who signed in can say that or take it back:
    // not an agent (the MCP tools drop lock and unlock, and so does this route), a key, a person's API token, a service.
    if ((patch.lock?.length || patch.unlock?.length) && !isSession(c.get('principal'))) {
      return c.json({ error: 'person_only', message: 'Only a person locks or unlocks a field' }, 403)
    }
    const { customer, skipped_fields } = await store.updateCustomer(orgOf(c), c.req.param('ref'), patch, auditOf(c, { org_id: orgOf(c) })).catch(fail)
    return c.json({ customer, skipped_fields })
  })

  app.delete('/customers/:ref', permit(org, 'customer.archive'), async (c) => {
    await store.archiveCustomer(orgOf(c), c.req.param('ref'), auditOf(c, { org_id: orgOf(c) })).catch(fail)
    return c.body(null, 204)
  })

  // Bring an archived record back. By id: an archived record has no other handle.
  app.post('/customers/:id/restore', permit(org, 'customer.archive'), async (c) => {
    const customer = await store.restoreCustomer(orgOf(c), c.req.param('id'), auditOf(c, { org_id: orgOf(c) })).catch(fail)
    return c.json({ customer })
  })

  // ── links: which person is at which company ───────────────────────────────

  app.get('/customers/:ref/links', permit(org, 'customer.read'), async (c) =>
    c.json({ links: await store.listLinks(orgOf(c), c.req.param('ref')).catch(fail) }))

  app.post(
    '/customers/:ref/links',
    permit(org, 'customer.write'),
    zValidator('json', z.object({ to: z.string().min(1), title: z.string().max(120).optional() })),
    async (c) => {
      const link = await store.addLink(orgOf(c), c.req.param('ref'), c.req.valid('json'), auditOf(c, { org_id: orgOf(c) })).catch(fail)
      return c.json({ link }, 201)
    },
  )

  app.patch(
    '/customers/:ref/links/:linkId',
    permit(org, 'customer.write'),
    zValidator('json', z.object({ title: z.string().max(120) })),
    async (c) => {
      const link = await store
        .retitleLink(orgOf(c), c.req.param('ref'), c.req.param('linkId'), c.req.valid('json').title, auditOf(c, { org_id: orgOf(c) }))
        .catch(fail)
      return c.json({ link })
    },
  )

  app.delete('/customers/:ref/links/:linkId', permit(org, 'customer.write'), async (c) => {
    await store.removeLink(orgOf(c), c.req.param('ref'), c.req.param('linkId'), auditOf(c, { org_id: orgOf(c) })).catch(fail)
    return c.body(null, 204)
  })

  return app
}
