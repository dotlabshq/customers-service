import { defineWebhooks } from '@baseworks/webhooks/catalog'
import { readCustomers, readLinks } from './projections.js'

/**
 * Which customers events leave the realm as webhooks, and which columns of
 * the record go with them (workspace ADR 0005 §2a). Data, not code that
 * runs: customers-service registers it with webhooks-service at boot, and
 * webhooks-service follows foldbase and shapes the payload from the row.
 *
 * `fields` is an allowlist. Left out on purpose:
 *   - `metadata`: what each product keeps for itself (quillpath's confidence
 *     and reasons live there); a product that wants it sent says so here;
 *   - `locked`: how this service handles later writes, not a fact about the
 *     customer.
 * A column added to `read_customers` later stays in until it is named here.
 */
export const CUSTOMERS_WEBHOOKS = defineWebhooks('customers', [
  {
    object: 'customer',
    projection: readCustomers,
    fields: [
      'short_id', 'external_id', 'kind', 'roles', 'name', 'email', 'phone', 'tax_id',
      'website', 'currency', 'address', 'created_at', 'updated_at',
    ],
    json: ['roles', 'address'],
    requires: 'customer.read',
    types: {
      'customer.created': { on: ['CustomerCreated'], description: 'A customer record was created.' },
      'customer.updated': { on: ['CustomerUpdated'], description: 'A customer record was changed.' },
      'customer.archived': { on: ['CustomerArchived'], description: 'A customer record was archived. The payload carries its id only.' },
      'customer.restored': { on: ['CustomerRestored'], description: 'An archived customer record was restored.' },
    },
  },
  {
    object: 'customer_link',
    projection: readLinks,
    fields: ['person_id', 'company_id', 'title', 'created_at', 'updated_at'],
    requires: 'customer.read',
    types: {
      'customer_link.created': { on: ['LinkCreated'], description: 'A person was linked to a company.' },
      'customer_link.updated': { on: ['LinkRetitled'], description: 'A link\'s title was changed.' },
      'customer_link.removed': { on: ['LinkRemoved'], description: 'A person was unlinked from a company. The payload carries the link id only.' },
    },
  },
])
