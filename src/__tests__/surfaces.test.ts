/**
 * The mounts (workspace ADR 0003) and the permission gate: the API under
 * `/api`, `/healthz` at the root only, the two older mounts kept for now, and
 * every route asking org-service for a permission, never for a role.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { generateKeyPairSync } from 'node:crypto'
import { parseJwtPayload } from '@baseworks/auth/jwt'
import {
  realm, bootTestFoldBase, fakeOrgService, makeServiceToken, makeTestApp, newOrgId, type FakeOrgOptions, type TestFoldBase,
} from './setup.js'
import { CUSTOMERS_ACTIONS, orgAccess, registerWithOrg } from '../lib/org.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
let fb: TestFoldBase
let app: App
let orgId: string
let restore: ReturnType<typeof fakeOrgService> | undefined

const json = async <T>(res: Response) => (await res.json()) as T
const as = (role: string, o: FakeOrgOptions = {}) => { restore?.(); restore = fakeOrgService({ [orgId]: role }, o) }

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => { orgId = newOrgId(); app = await makeTestApp(fb, orgId); as('owner') })
afterEach(() => { restore?.(); restore = undefined })

describe('the API is under /api', () => {
  it('answers there, discovery and the contract included', async () => {
    expect((await app.post('/api/customers', { name: 'Acme' })).status).toBe(201)
    expect((await json<{ customers: unknown[] }>(await app.get('/api/customers'))).customers).toHaveLength(1)
    expect((await json<{ name: string }>(await app.unauth('/api/.well-known/service'))).name).toBe('customers')
    expect((await app.unauth('/api/openapi.yaml')).status).toBe(200)
  })

  it('/healthz is at the root only, so no published prefix reaches it', async () => {
    expect((await app.unauth('/healthz')).status).toBe(200)
    expect((await app.unauth('/api/healthz')).status).toBe(401)
  })

  it('the older mounts still answer, with the same gates', async () => {
    expect((await app.get('/customers')).status).toBe(200)
    expect((await app.get('/v1/customers')).status).toBe(200)
    as('viewer')
    expect((await app.post('/v1/customers', { name: 'Acme' })).status).toBe(403)
  })
})

describe('a route asks for a permission', () => {
  it('a viewer reads and cannot write or archive', async () => {
    const made = await json<{ customer: { id: string } }>(await app.post('/api/customers', { name: 'Acme' }))
    as('viewer')
    expect((await app.get('/api/customers')).status).toBe(200)
    expect((await app.get(`/api/customers/${made.customer.id}`)).status).toBe(200)
    const refused = await app.post('/api/customers', { name: 'Beta' })
    expect(refused.status).toBe(403)
    expect(await json(refused)).toMatchObject({ error: 'forbidden', permission: 'customer.write' })
    expect((await app.patch(`/api/customers/${made.customer.id}`, { name: 'Acme 2' })).status).toBe(403)
    expect(await json(await app.del(`/api/customers/${made.customer.id}`))).toMatchObject({ permission: 'customer.archive' })
  })

  it('a member writes and archives', async () => {
    as('member')
    const made = await json<{ customer: { id: string } }>(await app.post('/api/customers', { name: 'Acme' }))
    expect((await app.patch(`/api/customers/${made.customer.id}`, { name: 'Acme 2' })).status).toBe(200)
    expect((await app.del(`/api/customers/${made.customer.id}`)).status).toBe(204)
  })

  it('with no manifest registered, a member of the org is refused everything', async () => {
    as('owner', { registered: false })
    expect((await app.get('/api/customers')).status).toBe(403)
    expect((await app.post('/api/customers', { name: 'Acme' })).status).toBe(403)
  })

  it('when org-service cannot be asked, the answer is 502 and not yes', async () => {
    as('owner', { permissionsDown: true })
    const res = await app.get('/api/customers')
    expect(res.status).toBe(502)
    expect((await json<{ error: string }>(res)).error).toBe('authz_unavailable')
  })

  it('a service token the manifest names acts as itself: org-service is not asked, nothing is logged', async () => {
    as('none')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // `stripe` is listed for customer.read; its client may sign as `stripe-service`
      const res = await app.get('/api/customers', { token: makeServiceToken('stripe-service') })
      expect(res.status).toBe(200)
      expect(restore!.calls.permissions).toBe(0)
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('service_call_not_listed'))).toEqual([])
    } finally { warn.mockRestore() }
  })
})

describe('the service registers its own actions', () => {
  type Seen = { url: string; auth: string; body: Record<string, any> }
  /** auth-service's `/service-token` (answering with a realm token for `customers`) and org-service's register route. */
  const authAndOrg = (seen: Seen[], registerStatus = 201) => (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    seen.push({ url, auth: String(new Headers(init?.headers).get('authorization') ?? ''), body: JSON.parse(String(init?.body)) })
    const json = (b: unknown, status: number) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } })
    if (url.endsWith('/service-token')) return json({ token: realm.sign({ sub: 'customers', type: 'service' }, 300), expires_in: 300 }, 200)
    return json(registerStatus === 201 ? { app: { name: 'customers' } } : { error: 'forbidden' }, registerStatus)
  }) as typeof fetch

  it('posts its manifest to /_/apps/register as the service customers, with a token auth issued for its client secret', async () => {
    const seen: Seen[] = []
    const access = orgAccess('http://org.test/api', { AUTH_URL: 'http://auth.test/api', CUSTOMERS_SERVICE_CLIENT_SECRET: 'customers-secret' }, authAndOrg(seen))
    expect(access.tokens?.method).toBe('client_secret')
    expect(await registerWithOrg(access, { attempts: 1, log: () => {} })).toBe(true)
    expect(seen.map((s) => s.url)).toEqual(['http://auth.test/api/service-token', 'http://org.test/_/apps/register'])
    expect(seen[0]!.body).toEqual({ client_id: 'customers', client_secret: 'customers-secret', expires_in: 300 })
    expect(parseJwtPayload(seen[1]!.auth.replace(/^Bearer /, ''))).toMatchObject({ sub: 'customers', type: 'service' })
    expect(seen[1]!.body['name']).toBe('customers')
    expect(seen[1]!.body['actions']).toEqual(CUSTOMERS_ACTIONS)
  })

  it('with SERVICE_PRIVATE_KEY it proves itself with a signed assertion and never sends the secret', async () => {
    const seen: Seen[] = []
    const key = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
    const access = orgAccess('http://org.test', { AUTH_URL: 'http://auth.test/api', AUTH_ISSUER: 'https://auth.test', SERVICE_PRIVATE_KEY: key, CUSTOMERS_SERVICE_CLIENT_SECRET: 'customers-secret', CUSTOMERS_SERVICE_CLIENT_ID: 'customers-prod' }, authAndOrg(seen))
    expect(access.tokens?.method).toBe('private_key_jwt')
    expect(await registerWithOrg(access, { attempts: 1, log: () => {} })).toBe(true)
    const asked = seen[0]!.body
    expect(asked['client_secret']).toBeUndefined()
    expect(JSON.stringify(seen)).not.toContain('customers-secret')
    expect(asked).toMatchObject({ client_id: 'customers-prod', client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer' })
    expect(parseJwtPayload(asked['client_assertion'])).toMatchObject({ iss: 'customers-prod', sub: 'customers-prod', aud: 'https://auth.test' })
  })

  it('without an identity (no credential, or no AUTH_URL) it does not register, and says so; JWT_SECRET is not read', async () => {
    const seen: Seen[] = []
    for (const env of [{ JWT_SECRET: 'test-secret-32-chars-long-enough!', AUTH_URL: 'http://auth.test/api' }, { CUSTOMERS_SERVICE_CLIENT_SECRET: 's' }]) {
      const access = orgAccess('http://org.test', env, authAndOrg(seen))
      expect(access.tokens).toBeNull()
      expect(await access.ownToken()).toBeNull()
      const log = vi.fn()
      expect(await registerWithOrg(access, { attempts: 1, log })).toBe(false)
      expect(log.mock.calls[0]![0]).toMatch(/no service identity/)
    }
    expect(seen).toEqual([])
  })

  it('a refusal is reported, never thrown', async () => {
    const access = orgAccess('http://org.test', { AUTH_URL: 'http://auth.test/api', CUSTOMERS_SERVICE_CLIENT_SECRET: 's' }, authAndOrg([], 403))
    expect(await registerWithOrg(access, { attempts: 1, log: () => {} })).toBe(false)
  })
})
