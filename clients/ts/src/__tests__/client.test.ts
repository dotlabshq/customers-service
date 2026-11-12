/**
 * @baseworks/customers 0.6.0: options are snake_case (`base_url`, `org_id`);
 * `baseUrl` and `orgId` are still read, deprecated, until the last caller has
 * moved (invoice, pay, stripe and billing build `createCustomersClient({ baseUrl, token, orgId })`).
 */
import { describe, expect, it } from 'vitest'
import { CustomersClient, createCustomersClient } from '../client.js'

const seen: Array<{ url: string; org: string | null; auth: string | null }> = []
const f = (async (url: string, init?: RequestInit) => {
  const h = new Headers(init?.headers)
  seen.push({ url: String(url), org: h.get('x-org-id'), auth: h.get('authorization') })
  return new Response(JSON.stringify({ customers: [], next_cursor: null }), { status: 200 })
}) as unknown as typeof fetch

describe('options', () => {
  it.each([
    ['snake_case', { base_url: 'http://c.test/api/', org_id: 'org-1' }],
    ['deprecated camelCase', { baseUrl: 'http://c.test/api/', orgId: 'org-1' }],
  ])('%s: the base, the org header and the token are the same', async (_n, o) => {
    seen.length = 0
    await createCustomersClient({ ...o, token: 't', fetch: f }).api('GET', '/customers')
    expect(seen).toEqual([{ url: 'http://c.test/api/customers', org: 'org-1', auth: 'Bearer t' }])
  })

  it('withOrg moves to another org, whichever spelling the client was built with', async () => {
    for (const o of [{ base_url: 'http://c.test' }, { baseUrl: 'http://c.test' }]) {
      seen.length = 0
      await new CustomersClient({ ...o, org_id: 'org-1', fetch: f }).withOrg('org-2').api('GET', '/customers')
      expect(seen[0]!.org).toBe('org-2')
    }
    seen.length = 0
    await new CustomersClient({ baseUrl: 'http://c.test', orgId: 'org-1', fetch: f }).withOrg('org-3').api('GET', '/customers')
    expect(seen[0]!.org).toBe('org-3')
  })

  it('no org: no header; no base: an error that names base_url', async () => {
    seen.length = 0
    await new CustomersClient({ base_url: 'http://c.test', fetch: f }).api('GET', '/customers')
    expect(seen[0]!.org).toBeNull()
    expect(() => new CustomersClient({} as never)).toThrow(/base_url/)
  })
})
