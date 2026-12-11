import { describe, expect, it, vi } from 'vitest'
import { CUSTOMERS_WEBHOOKS } from '@baseworks/customers/webhooks'
import { CustomerEvents, LinkEvents } from '@baseworks/customers/events'
import { keepRegistering } from '@baseworks/webhooks/catalog'
import { orgAccess } from '../lib/org.js'
import { realm } from './setup.js'

/**
 * The webhook catalog (workspace ADR 0005): what leaves the realm. Checked
 * against this service's own events and projections, so a renamed event or
 * column fails here, not at delivery.
 */
describe('CUSTOMERS_WEBHOOKS', () => {
  it('names every customer and link event, each once', () => {
    const events = CUSTOMERS_WEBHOOKS.types.flatMap((t) => t.events.map((e) => e.event)).sort()
    const declared = [...Object.keys(CustomerEvents.schemas), ...Object.keys(LinkEvents.schemas)].sort()
    expect(events).toEqual(declared)
  })

  it('sends the record and never metadata or field locks', () => {
    const customer = CUSTOMERS_WEBHOOKS.types.find((t) => t.type === 'customer.updated')!
    expect(customer).toMatchObject({ table: 'read_customers', requires: 'customer.read', object: 'customer' })
    expect(customer.fields).toContain('name')
    expect(customer.fields).toContain('external_id')
    expect(customer.fields).not.toContain('metadata')
    expect(customer.fields).not.toContain('locked')
    expect(CUSTOMERS_WEBHOOKS.types.find((t) => t.type === 'customer.archived')!.events[0]!.op).toBe('delete')
  })

  it('is registered as customers-service itself, with its own identity', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 204 }))
    // its realm token comes from auth-service for its own credential (ADR 0013), not from a shared secret
    const asked: unknown[] = []
    const auth = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      asked.push(JSON.parse(String(init?.body)))
      return new Response(JSON.stringify({ token: realm.sign({ sub: 'customers', type: 'service' }, 300), expires_in: 300 }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof globalThis.fetch
    const org = orgAccess('http://org.test', { AUTH_URL: 'http://auth.test/api', CUSTOMERS_SERVICE_CLIENT_SECRET: 'customers-secret' }, auth)
    const log = vi.fn()
    keepRegistering(CUSTOMERS_WEBHOOKS, { baseUrl: 'http://webhooks.test', token: async () => (await org.ownToken())!, fetch, log })
    await vi.waitFor(() => expect(log).toHaveBeenCalled())
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('http://webhooks.test/_/catalog/register')
    const token = String((init.headers as Record<string, string>)['authorization']).slice(7)
    const claims = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString())
    expect(claims).toMatchObject({ sub: 'customers', type: 'service' })
    expect(JSON.parse(String(init.body)).service).toBe('customers')
    expect(asked).toEqual([{ client_id: 'customers', client_secret: 'customers-secret', expires_in: 300 }])
  })
})
