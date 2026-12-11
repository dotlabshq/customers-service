/**
 * The realm, end to end, in one process (workspace ADR 0004, before any product
 * is told about the new model).
 *
 * ONE foldbase binary, and four real services built in-process: auth, iam, org
 * and customers. A `fetch` router sends each service's base URL to its app, so
 * they call each other the way they do on a network: customers → org, iam →
 * org, org → iam, auth → iam, and every service → auth's JWKS and
 * `/exchange-key`. The realm is ES256-only (no shared secret exists), with
 * service clients in AUTH_SERVICE_CLIENTS. Everything is generated here: no
 * `.env*` file is read, no running service or dev data is touched.
 *
 * foldbase too has no secret (workspace ADR 0013, customers' step 3): the Go
 * binary (0.6.0) verifies tokens through auth-service's JWKS only
 * (`FOLDBASE_REQUIRE_JWKS=1`), and auth-service is also served on a real local
 * port so foldbase can fetch it. customers is given no `FOLDBASE_TOKEN`: its
 * foldbase client is built by its own `customersFoldbase()` and asks auth for a
 * token for audience `foldbase` with its client secret (scenarios 1–16) and, in
 * a second customers, with a key pair (`AUTH_SERVICE_KEYS` +
 * `SERVICE_PRIVATE_KEY`, scenario 17). Scenario 18 shows foldbase refusing a
 * realm-audience token and an HS256 one; scenario 19 the service callers (D6)
 * with real service tokens. The other services' foldbase clients use the
 * test's own client (`e2e-services`), also through auth.
 *
 * What is NOT driven: a browser sign-in. A person "signs in" by auth-service
 * being told the identity the way it tells iam after an OIDC callback (iam
 * `/_/sync`, with a REAL service token from auth's `/api/service-token`), and
 * the session token is minted by auth-service's own mint function (the one its
 * callback uses). From there every step is a real HTTP route.
 *
 * The caches are off (role cache, permission cache, exchange memory) except
 * where a scenario is about one.
 *
 * The scenarios run in order and share the world they build.
 */
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPublicKey, generateKeyPairSync, randomBytes } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { serve, type ServerType } from '@hono/node-server'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { FoldBase } from '../../../../foldbase/clients/ts/dist/index.js'
// @ts-expect-error — plain ESM helper, no types
import { bootServer } from '../../../../foldbase/conformance/harness.mjs'
import { loadSigningKey, mint } from '@baseworks/auth/identity'
import { parseJwtPayload } from '@baseworks/auth/jwt'
import { hs256 } from '@baseworks/auth/testing'
import { serviceToken } from '@baseworks/auth/service-token'
import { resetAuthExchange, resetAuthVerifier } from '@baseworks/auth/hono'
import { createApp as createAuth } from '../../../../auth-service/src/app.js'
import { mintIdentityToken } from '../../../../auth-service/src/lib/mint.js'
import { resetRealm } from '../../../../auth-service/src/lib/realm.js'
import { createApp as createIam, registerDefinitions as iamDefinitions } from '../../../../iam-service/src/app.js'
import { orgAccess as iamOrgAccess, registerWithOrg as iamRegister } from '../../../../iam-service/src/lib/org.js'
import { createApp as createOrg, registerDefinitions as orgDefinitions } from '../../../../org-service/src/app.js'
import { createApp as createCustomers, registerDefinitions as customersDefinitions } from '../../app.js'
import { orgAccess as customersOrgAccess } from '../../lib/org.js'
import { customersFoldbase, registerDefinitionsWithRetry } from '../../lib/foldbase.js'
import { readiness } from '../../lib/ready.js'

const here = dirname(fileURLToPath(import.meta.url))
const ISSUER = 'https://auth.e2e.test'
const AUDIENCE = 'e2e-realm'
const CLIENT_SECRETS = { 'auth-service': 's0-' + randomBytes(8).toString('hex'), customers: 's1-' + randomBytes(8).toString('hex'), iam: 's2-' + randomBytes(8).toString('hex'), e2eapp: 's3-' + randomBytes(8).toString('hex'), stripe: 's5-' + randomBytes(8).toString('hex'), 'e2e-services': 's6-' + randomBytes(8).toString('hex') }
/** customers' key pair (method B): the private half for its environment, the public half for auth's `AUTH_SERVICE_KEYS`. */
const CUSTOMERS_KEY = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const CUSTOMERS_PRIVATE_PEM = CUSTOMERS_KEY.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
const CUSTOMERS_PUBLIC_B64 = Buffer.from(createPublicKey(CUSTOMERS_KEY.privateKey).export({ type: 'spki', format: 'pem' }) as string).toString('base64')

class Kv {
  private m = new Map<string, string>()
  async get(k: string) { return this.m.get(k) ?? null }
  async set(k: string, v: string) { this.m.set(k, v); return this }
  async del(k: string) { this.m.delete(k); return this }
}

// ── the world ─────────────────────────────────────────────────────────────────

type Seen = { host: string; method: string; path: string; authorization: string; body: string }
const traffic: Seen[] = []
/** Authorization headers carrying an API token that a service sent ONTO another service (never the first hop). */
const bwtOnward: Seen[] = []
/** Every request to auth's `/service-token`, never cleared: who asked for which audience, proving itself how. */
const serviceTokenAsks: Array<Record<string, unknown>> = []
let inFlight = 0
const savedEnv = { ...process.env }
const realFetch = globalThis.fetch

let fbStop: () => Promise<void>
let fbBase = ''
let fbLog: () => string = () => ''
let authServer: ServerType | undefined
let authPort = 0
/** The test's own foldbase token source: client `e2e-services`, audience `foldbase`, asked of auth. */
let testFbToken: () => Promise<string>
/** What customers' own foldbase wiring said, per customers instance. */
const custFbLog: Record<string, string[]> = { secret: [], key: [] }
let custFbMode: Record<string, string> = {}
let readyBefore = true
let readyRegistered = false
let apps: Record<string, { fetch: (r: Request) => Response | Promise<Response> }>
let customersCached: { fetch: (r: Request) => Response | Promise<Response> }
const rawFor = (tenant: string) => new FoldBase({ baseUrl: fbBase, token: testFbToken, tenant }).withAuth({ uid: 'e2e', role: 'admin' })

const router = (async (input: string | URL | Request, init?: RequestInit) => {
  const req = new Request(input as never, init)
  const host = new URL(req.url).hostname
  const app = apps?.[host]
  if (!app) return realFetch(input as never, init)
  const body = ['GET', 'HEAD'].includes(req.method) ? '' : await req.clone().text()
  const seen = { host, method: req.method, path: new URL(req.url).pathname, authorization: req.headers.get('authorization') ?? '', body }
  traffic.push(seen)
  if (host === 'auth.test' && seen.path === '/api/service-token') serviceTokenAsks.push(JSON.parse(body || '{}'))
  // the first hop of a test's request is the outermost router call; anything inside it is one service calling another
  if (inFlight > 0 && seen.authorization.startsWith('Bearer bwt_')) bwtOnward.push(seen)
  inFlight++
  try { return await app.fetch(req) } finally { inFlight-- }
}) as typeof fetch

interface Res { status: number; body: Record<string, any>; text: string }
async function call(host: string, method: string, path: string, o: { token?: string; body?: unknown; org?: string } = {}): Promise<Res> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (o.token) headers['authorization'] = `Bearer ${o.token}`
  if (o.org) headers['x-org-id'] = o.org
  const res = await router(`http://${host}${path}`, { method, headers, ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }) })
  const text = await res.text()
  let body: Record<string, any> = {}
  try { body = JSON.parse(text) } catch { /* not json */ }
  return { status: res.status, body, text }
}
const auth = (m: string, p: string, o?: Parameters<typeof call>[3]) => call('auth.test', m, `/api${p}`, o)
const iam = (m: string, p: string, o?: Parameters<typeof call>[3]) => call('iam.test', m, `/api${p}`, o)
const org = (m: string, p: string, o?: Parameters<typeof call>[3]) => call('org.test', m, `/api${p}`, o)
const cust = (m: string, p: string, o?: Parameters<typeof call>[3]) => call('customers.test', m, `/api${p}`, o)
/** The second customers: the same code, its credential a key pair. */
const custKey = (m: string, p: string, o?: Parameters<typeof call>[3]) => call('customers-key.test', m, `/api${p}`, o)

const decode = (jwt: string) => parseJwtPayload(jwt) as Record<string, any>
const bearerOf = (s: Seen) => s.authorization.replace(/^Bearer /, '')
async function eventually<T>(fn: () => Promise<T | false | undefined | null>, ms = 5000): Promise<T> {
  const until = Date.now() + ms
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > until) throw new Error('eventually: gave up'); await new Promise((r) => setTimeout(r, 25)) }
}

interface Person { id: string; handle: string; email: string; session: string }
async function signIn(name: string): Promise<Person> {
  // What auth-service does after an OIDC callback: tell iam who this is, as itself.
  const svc = await auth('POST', '/service-token', { body: { client_id: 'auth-service', client_secret: CLIENT_SECRETS['auth-service'] } })
  expect(svc.status).toBe(200)
  const synced = await call('iam.test', 'POST', '/_/sync', { token: svc.body['token'], body: { subject: `sub-${name}`, issuer: 'https://idp.e2e.test', email: `${name}@e2e.test`, name } })
  expect(synced.status).toBe(200)
  const id = synced.body['user'].id as string
  const session = (await mintIdentityToken({ sub: id, type: 'human', expires_in_seconds: 3600 }))!
  const me = await iam('GET', '/me', { token: session })
  return { id, handle: me.body['user'].handle, email: `${name}@e2e.test`, session }
}

const P = {} as Record<'ada' | 'bob' | 'carol' | 'dan' | 'eve', Person>
let A = { id: '', slug: 'acme', short_id: '' }
let B = { id: '', slug: 'globex', short_id: '' }

beforeAll(async () => {
  // The realm: an ES256 key made here, a realm with no shared secret.
  const pemKey = () => generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
  Object.assign(process.env, {
    AUTH_SIGNING_KEY: Buffer.from(pemKey()).toString('base64'),
    AUTH_ISSUER: ISSUER, AUTH_AUDIENCE: AUDIENCE, APP_PUBLIC_URL: ISSUER,
    AUTH_SERVICE_CLIENTS: Object.entries(CLIENT_SECRETS).map(([k, v]) => `${k}:${v}`).join(','),
    // customers may also prove itself with a key (method B); customers and the test's client may ask for foldbase tokens
    AUTH_SERVICE_KEYS: `customers=${CUSTOMERS_PUBLIC_B64}`,
    AUTH_SERVICE_AUDIENCES: 'foldbase=customers,e2e-services',
    AUTH_JWKS_URI: 'http://auth.test/api/.well-known/jwks.json', AUTH_URL: 'http://auth.test/api',
    IAM_SERVICE_URL: 'http://iam.test', ORG_SERVICE_URL: 'http://org.test',
    ORG_ROLE_CACHE_SECONDS: '0', CUSTOMERS_PERMISSION_CACHE_SECONDS: '0', AUTH_EXCHANGE_CACHE: 'off',
    IAM_VERIFY_CALLERS: 'auth-service', CUSTOMERS_SERVICE_CLIENT_SECRET: CLIENT_SECRETS.customers, IAM_SERVICE_CLIENT_SECRET: CLIENT_SECRETS.iam,
  })
  delete process.env['JWT_SECRET']
  for (const k of ['FOLDBASE_TOKEN', 'BASEWORKS_TOKEN', 'FOLDBASE_JWT_SECRET', 'SERVICE_PRIVATE_KEY', 'ENFORCE_SERVICE_ACTIONS', 'SERVICE_CALLERS']) delete process.env[k]
  delete process.env['IAM_ORG_TOKEN_ISSUERS']
  delete process.env['ORG_MEMBERSHIP_WRITERS']
  resetRealm(); resetAuthVerifier(); resetAuthExchange()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.stubGlobal('fetch', router)

  // auth-service, the real one, also on a real port: foldbase (a Go process) fetches its JWKS from there.
  const authApp = createAuth({ kv: new Kv() as never })
  authServer = await new Promise<ServerType>((ok) => { const s = serve({ fetch: authApp.fetch, port: 0, hostname: '127.0.0.1' }, () => ok(s)) })
  authPort = (authServer.address() as AddressInfo).port
  // auth answers first: the other services ask it for their foldbase tokens while they boot
  apps = { 'auth.test': authApp }

  // foldbase 0.6.0 with no secret at all: ES256 through auth's JWKS, HS256 refused.
  const es = await bootServer({ cmd: './bin/foldbase', dir: resolve(here, '../../../../foldbase/go'), env: {
    FOLDBASE_AUTH: 'service-jwt',
    FOLDBASE_JWKS_URI: `http://127.0.0.1:${authPort}/api/.well-known/jwks.json`,
    FOLDBASE_JWT_ISSUER: ISSUER,
    FOLDBASE_REQUIRE_JWKS: '1',
    FOLDBASE_JWT_SECRET: '', JWT_SECRET: '',
  } })
  fbBase = es.base; fbStop = es.stop; fbLog = es.log
  testFbToken = serviceToken({ auth_url: 'http://auth.test/api', client_id: 'e2e-services', client_secret: CLIENT_SECRETS['e2e-services'], audience: 'foldbase', fetch: router })
  const fbFor = (tenant: string) => new FoldBase({ baseUrl: fbBase, token: testFbToken, tenant })

  const iamFb = fbFor('iam'); await iamDefinitions(iamFb)
  const orgFb = fbFor('org'); await orgDefinitions(orgFb)

  // customers, wired as index.ts wires it: no FOLDBASE_TOKEN, so its foldbase token comes from auth on its own credential.
  const custEnv = { ...process.env, FOLDBASE_SERVICE_URL: fbBase }
  const custOrg = customersOrgAccess('http://org.test', custEnv, router)
  const custFb = customersFoldbase(custOrg.tokens, custEnv, (l) => custFbLog['secret']!.push(l))
  await customersDefinitions(custFb.fb)
  // the second customers: the same, with SERVICE_PRIVATE_KEY (its secret stays set, and is not used)
  const custKeyEnv = { ...custEnv, SERVICE_PRIVATE_KEY: Buffer.from(CUSTOMERS_PRIVATE_PEM).toString('base64') }
  const custKeyOrg = customersOrgAccess('http://org.test', custKeyEnv, router)
  const custKeyFb = customersFoldbase(custKeyOrg.tokens, custKeyEnv, (l) => custFbLog['key']!.push(l))
  custFbMode = { secret: custFb.mode, key: custKeyFb.mode }
  // as index.ts boots: not ready until the projections are registered through the JWKS-only foldbase
  const custKeyReady = readiness({ service: 'customers-service', waiting_for: 'its projections are not registered with foldbase yet' })
  readyBefore = custKeyReady.ready
  readyRegistered = await registerDefinitionsWithRetry(custKeyFb.fb, { ready: custKeyReady, attempts: 3, delay_ms: 50, log: () => {} })

  const iamOrg = iamOrgAccess(process.env, router)!
  apps = {
    'auth.test': authApp,
    'iam.test': createIam(iamFb, { org: iamOrg }),
    'org.test': createOrg(orgFb),
    'customers.test': createCustomers(custFb.fb, 'http://org.test', { org: custOrg }),
    'customers-key.test': createCustomers(custKeyFb.fb, 'http://org.test', { org: custKeyOrg, ready: custKeyReady }),
  }
  // The same service with the permission cache ON, for the probe at the end.
  customersCached = createCustomers(custFb.fb, 'http://org.test', { org: customersOrgAccess('http://org.test', { ...process.env, CUSTOMERS_PERMISSION_CACHE_SECONDS: '15' }, router) })
  ;(globalThis as Record<string, unknown>)['__e2e'] = { iamOrg, custOrg, custKeyOrg }
}, 60_000)

afterAll(async () => {
  vi.unstubAllGlobals(); vi.restoreAllMocks()
  process.env = { ...savedEnv }
  resetRealm(); resetAuthVerifier(); resetAuthExchange()
  await fbStop?.()
  await new Promise<void>((r) => (authServer ? authServer.close(() => r()) : r()))
})

type CustOrg = { register(): Promise<void>; tokens: { (aud?: string): Promise<string>; for(aud?: string): () => Promise<string>; method: string } | null }
const handlers = () => (globalThis as Record<string, any>)['__e2e'] as { iamOrg: { register(): Promise<void> }; custOrg: CustOrg; custKeyOrg: CustOrg }

// ── 1 ─────────────────────────────────────────────────────────────────────────

describe('1. boot: the manifest, and what happens before it', () => {
  it('a member is refused until customers has registered its actions, and allowed after', async () => {
    for (const n of ['ada', 'bob', 'carol', 'dan', 'eve'] as const) P[n] = await signIn(n)
    const a = await org('POST', '/orgs', { token: P.ada.session, body: { name: 'Acme', slug: 'acme' } })
    expect(a.status).toBe(201)
    A = { id: a.body['org'].id, slug: 'acme', short_id: a.body['org'].short_id }
    const b = await org('POST', '/orgs', { token: P.eve.session, body: { name: 'Globex', slug: 'globex' } })
    B = { id: b.body['org'].id, slug: 'globex', short_id: b.body['org'].short_id }
    for (const [who, role] of [['bob', 'member'], ['carol', 'viewer'], ['dan', 'admin']] as const) {
      expect((await org('POST', '/orgs/acme/members', { token: P.ada.session, body: { user_id: P[who].id, role } })).status).toBe(201)
    }
    expect((await org('POST', '/orgs/globex/members', { token: P.eve.session, body: { user_id: P.bob.id, role: 'member' } })).status).toBe(201)

    // before: org-service knows no `customers` app, so nothing is allowed
    const before = await cust('GET', '/customers', { token: P.bob.session, org: 'acme' })
    expect(before.status).toBe(403)
    expect(before.body).toMatchObject({ error: 'forbidden', permission: 'customer.read' })
    expect((await cust('GET', '/customers', { token: P.ada.session, org: 'acme' })).status).toBe(403)

    // customers registers as itself, with a service token auth-service issued to it
    await handlers().custOrg.register()
    const apps = (await org('GET', '/apps', { token: P.ada.session })).body['apps'] as Array<{ name: string }>
    expect(apps.map((x) => x.name)).toContain('customers')
    const after = await cust('GET', '/customers', { token: P.bob.session, org: 'acme' })
    expect(after.status).toBe(200)
    expect(after.body).toMatchObject({ customers: [] })

    // iam registers its own actions (org keys), and a small app of the test's own for the rules customers does not have
    await handlers().iamOrg.register()
    const svc = await auth('POST', '/service-token', { body: { client_id: 'e2eapp', client_secret: CLIENT_SECRETS.e2eapp } })
    const reg = await call('org.test', 'POST', '/_/apps/register', {
      token: svc.body['token'],
      body: {
        name: 'e2eapp', origin: 'https://e2eapp.test',
        actions: {
          'doc.read': { min_role: 'viewer', access: 'read' },
          'doc.session': { min_role: 'member', requires: 'session' },
          'doc.nomachine': { min_role: 'viewer', access: 'read', deny_kinds: ['machine'] },
        },
      },
    })
    expect(reg.status).toBe(201)
    // the registration was written by org-service under the service's name
    expect((await rawFor('org').readAll({ limit: 10_000 })).some((e) => e.type === 'AppRegistered' && e.actor === 'service:e2eapp')).toBe(true)
  })
})

// ── 2 ─────────────────────────────────────────────────────────────────────────

describe('2. a person signs in, makes an organization and a customer; another organization sees none of it', () => {
  it('handle, organization, customer, isolation, and what was stored', async () => {
    expect(P.ada.handle).toBe('ada')
    expect(P.bob.handle).toBe('bob')
    const made = await cust('POST', '/customers', { token: P.ada.session, org: 'acme', body: { name: 'Acme Ltd' } })
    expect(made.status).toBe(201)
    expect(made.body['customer']).toMatchObject({ name: 'Acme Ltd', kind: 'company' })

    const listed = await cust('GET', '/customers', { token: P.bob.session, org: 'acme' })
    expect(listed.body['customers'].map((c: { name: string }) => c.name)).toEqual(['Acme Ltd'])

    // eve is in the other organization: not a member of acme, and sees none of its customers in her own
    expect((await cust('GET', '/customers', { token: P.eve.session, org: 'acme' })).status).toBe(403)
    const eveOwn = await cust('GET', '/customers', { token: P.eve.session, org: 'globex' })
    expect(eveOwn.status).toBe(200)
    expect(eveOwn.body['customers']).toEqual([])

    // stored: one customer in acme's tenant (the org id), none in globex's
    const inA = await rawFor(A.id).query('customers', {})
    const inB = await rawFor(B.id).query('customers', {})
    expect(inA.rows).toHaveLength(1)
    expect(inB.rows).toHaveLength(0)
  })
})

// ── 3 ─────────────────────────────────────────────────────────────────────────

let roToken = { secret: '', id: '' }
describe('3. a read-only personal API token', () => {
  it('reads, is refused a write (permission named), cannot mint or revoke tokens at iam, cannot add a member at org', async () => {
    const issued = await iam('POST', '/tokens', { token: P.bob.session, body: { name: 'ro', type: 'user', scopes: ['read'] } })
    expect(issued.status).toBe(201)
    roToken = { secret: issued.body['secret'], id: issued.body['token'].id }
    expect(roToken.secret).toMatch(/^bwt_/)

    const read = await cust('GET', '/customers', { token: roToken.secret, org: 'acme' })
    expect(read.status).toBe(200)
    expect(read.body['customers'].map((c: { name: string }) => c.name)).toEqual(['Acme Ltd'])

    const write = await cust('POST', '/customers', { token: roToken.secret, org: 'acme', body: { name: 'Nope Inc' } })
    expect(write.status).toBe(403)
    expect(write.body).toMatchObject({ error: 'forbidden', permission: 'customer.write' })

    const mint = await iam('POST', '/tokens', { token: roToken.secret, body: { name: 'more', type: 'user', scopes: ['read', 'write'] } })
    expect(mint.status).toBe(403)
    expect(mint.body['error']).toBe('session_required')
    const revoke = await iam('DELETE', `/tokens/${roToken.id}`, { token: roToken.secret })
    expect(revoke.status).toBe(403)
    expect(revoke.body['error']).toBe('session_required')
    const member = await org('POST', '/orgs/acme/members', { token: roToken.secret, body: { user_id: P.eve.id, role: 'owner' } })
    expect(member.status).toBe(403)
    expect(member.body['error']).toBe('session_required')

    // nothing was written by any of it
    expect((await rawFor(A.id).query('customers', {})).rows).toHaveLength(1)
    expect((await iam('GET', '/tokens', { token: P.bob.session })).body['tokens'].map((t: { name: string }) => t.name)).toEqual(['ro'])
    expect((await org('GET', '/orgs/acme/members', { token: P.ada.session })).body['members'].map((m: { user_id: string }) => m.user_id)).not.toContain(P.eve.id)
    // and the token still works afterwards: a refusal is not a revocation
    expect((await cust('GET', '/customers', { token: roToken.secret, org: 'acme' })).status).toBe(200)
  })
})

// ── 4 ─────────────────────────────────────────────────────────────────────────

let rwToken = { secret: '', id: '' }
describe('4. a write personal API token', () => {
  it('writes a customer, and what reached org-service was the exchanged JWT, never the bwt_', async () => {
    const issued = await iam('POST', '/tokens', { token: P.bob.session, body: { name: 'rw', type: 'user', scopes: ['read', 'write'] } })
    rwToken = { secret: issued.body['secret'], id: issued.body['token'].id }
    traffic.length = 0
    const made = await cust('POST', '/customers', { token: rwToken.secret, org: 'acme', body: { name: 'Beta GmbH' } })
    expect(made.status).toBe(201)
    expect((await rawFor(A.id).query('customers', {})).rows.map((r) => r['name']).sort()).toEqual(['Acme Ltd', 'Beta GmbH'])

    // customers received the API token; it went to auth once to be exchanged…
    expect(traffic.find((t) => t.host === 'customers.test')!.authorization).toBe(`Bearer ${rwToken.secret}`)
    const exchanges = traffic.filter((t) => t.host === 'auth.test' && t.path === '/api/exchange-key')
    expect(exchanges.length).toBeGreaterThanOrEqual(1)
    expect(JSON.parse(exchanges[0]!.body).token).toBe(rwToken.secret)
    // …and everything it sent on to org-service carried the realm token
    const toOrg = traffic.filter((t) => t.host === 'org.test')
    expect(toOrg.length).toBeGreaterThanOrEqual(2)
    for (const t of toOrg) {
      expect(t.authorization, `${t.method} ${t.path}`).not.toContain('bwt_')
      expect(t.authorization.split('.')).toHaveLength(3)
    }
    expect(decode(bearerOf(toOrg[0]!))).toMatchObject({ sub: P.bob.id, type: 'assistant', kind: 'human', via: 'token', credential_id: rwToken.id, access: ['read', 'write'], iss: ISSUER, aud: AUDIENCE })
    // and the secret appears nowhere else on the wire than in the request to be exchanged
    const leaks = traffic.filter((t) => (t.authorization + t.body).includes(rwToken.secret) && !(t.host === 'customers.test' || (t.host === 'auth.test' && t.path === '/api/exchange-key') || (t.host === 'iam.test' && t.path === '/_/tokens/verify')))
    expect(leaks).toEqual([])
  })
})

// ── 5 ─────────────────────────────────────────────────────────────────────────

let agent = { id: '', actor: '', secret: '', tokenId: '' }
describe('5. an agent', () => {
  it('is made by the person, acts for them, and is refused what only a person may do — on the record', async () => {
    const created = await iam('POST', '/agents', { token: P.bob.session, body: { name: 'dev' } })
    expect(created.status).toBe(201)
    agent.id = created.body['agent'].id
    agent.actor = created.body['agent'].actor
    expect(agent.actor).toBe(`agent:dev@${P.bob.handle}`)
    const issued = await iam('POST', `/agents/${agent.id}/tokens`, { token: P.bob.session, body: { name: 'laptop', access: 'write', org_id: A.id } })
    expect(issued.status).toBe(201)
    agent.secret = issued.body['secret']; agent.tokenId = issued.body['token'].id

    const made = await cust('POST', '/customers', { token: agent.secret, org: 'acme', body: { name: 'Gamma SA' } })
    expect(made.status).toBe(201)
    expect((await rawFor(A.id).query('customers', {})).rows.map((r) => r['name'])).toContain('Gamma SA')

    // a `requires: session` action: refused for the agent, allowed for the person who owns it
    const ask = (token: string) => org('POST', '/authz/check', { token, body: { app: 'e2eapp', action: 'doc.session', scope_id: A.id } })
    expect((await ask(agent.secret)).body).toMatchObject({ allowed: false, reason: 'session_only', role: 'member' })
    expect((await ask(P.bob.session)).body).toMatchObject({ allowed: true, role: 'member' })

    // …and the refusal is written down for the organization's admin to read
    const found = await eventually(async () => {
      const list = await org('GET', '/orgs/acme/denials', { token: P.ada.session })
      return (list.body['denials'] as Array<Record<string, any>>).find((d) => d['actor_id'] === agent.id)
    })
    expect(found).toMatchObject({
      app: 'e2eapp', action: 'doc.session', reason: 'session_only', kind: 'agent', actor: agent.actor,
      on_behalf_of: `user:${P.bob.id}`, via: 'token', credential_id: agent.tokenId, org_id: A.id,
    })
    // the person's own refused ask is not an agent's: a member cannot read the denials
    expect((await org('GET', '/orgs/acme/denials', { token: P.bob.session })).status).toBe(403)
    expect((await org('GET', '/orgs/acme/denials', { token: agent.secret })).status).toBe(403)
  })
})

// ── 6 ─────────────────────────────────────────────────────────────────────────

describe('6. the agent\'s token is bound to its organization', () => {
  it('is refused in the other organization where its owner is also a member', async () => {
    // bob is a member of globex too, and his own session works there
    expect((await cust('GET', '/customers', { token: P.bob.session, org: 'globex' })).status).toBe(200)
    for (const ref of [B.slug, B.id, B.short_id]) {
      const r = await cust('GET', '/customers', { token: agent.secret, org: ref })
      expect(r.status, ref).toBe(403)
    }
    expect((await org('GET', `/authz/role?scope=${B.id}`, { token: agent.secret })).body).toEqual({ role: 'none' })
    expect((await org('GET', '/orgs/globex', { token: agent.secret })).status).toBe(404)
    expect((await org('GET', '/orgs', { token: agent.secret })).body['orgs'].map((o: { slug: string }) => o.slug)).toEqual(['acme'])
    // …and still works at home
    expect((await cust('GET', '/customers', { token: agent.secret, org: 'acme' })).status).toBe(200)
    expect((await rawFor(B.id).query('customers', {})).rows).toHaveLength(0)
  })
})

// ── 7 ─────────────────────────────────────────────────────────────────────────

describe('7. the owner leaves the organization', () => {
  it('the agent is refused on the next request; added back, it is allowed again', async () => {
    expect((await org('DELETE', `/orgs/acme/members/${P.bob.id}`, { token: P.ada.session })).status).toBe(200)
    const refused = await cust('GET', '/customers', { token: agent.secret, org: 'acme' })
    expect(refused.status).toBe(403)
    expect((await cust('POST', '/customers', { token: agent.secret, org: 'acme', body: { name: 'Ghost' } })).status).toBe(403)
    expect((await rawFor(A.id).query('customers', {})).rows.map((r) => r['name'])).not.toContain('Ghost')
    // bob's own tokens: the same
    expect((await cust('GET', '/customers', { token: rwToken.secret, org: 'acme' })).status).toBe(403)

    expect((await org('POST', '/orgs/acme/members', { token: P.ada.session, body: { user_id: P.bob.id, role: 'member' } })).status).toBe(201)
    expect((await cust('GET', '/customers', { token: agent.secret, org: 'acme' })).status).toBe(200)
    expect((await cust('GET', '/customers', { token: rwToken.secret, org: 'acme' })).status).toBe(200)
  })
})

// ── 8 ─────────────────────────────────────────────────────────────────────────

describe('8. suspended, resumed, removed', () => {
  it('a suspended agent is refused, a resumed one is allowed, a removed one never again', async () => {
    const made = await iam('POST', '/agents', { token: P.bob.session, body: { name: 'tmp' } })
    const id = made.body['agent'].id
    const secret = (await iam('POST', `/agents/${id}/tokens`, { token: P.bob.session, body: { name: 't', access: 'write', org_id: A.id } })).body['secret']
    expect((await cust('GET', '/customers', { token: secret, org: 'acme' })).status).toBe(200)

    expect((await iam('PATCH', `/agents/${id}`, { token: P.bob.session, body: { state: 'suspended' } })).status).toBe(200)
    for (const path of [['cust', 'GET', '/customers'] as const]) {
      const r = await cust(path[1], path[2], { token: secret, org: 'acme' })
      expect(r.status).toBe(401)
    }
    expect((await org('GET', '/orgs', { token: secret })).status).toBe(401)
    expect((await iam('GET', '/agents', { token: secret })).status).toBe(401)

    expect((await iam('PATCH', `/agents/${id}`, { token: P.bob.session, body: { state: 'active' } })).status).toBe(200)
    expect((await cust('POST', '/customers', { token: secret, org: 'acme', body: { name: 'Delta' } })).status).toBe(201)

    expect((await iam('DELETE', `/agents/${id}`, { token: P.bob.session })).status).toBe(200)
    expect((await cust('GET', '/customers', { token: secret, org: 'acme' })).status).toBe(401)
    expect((await iam('PATCH', `/agents/${id}`, { token: P.bob.session, body: { state: 'active' } })).status).toBe(404)
    expect((await cust('GET', '/customers', { token: secret, org: 'acme' })).status).toBe(401)
    // the record stays, with its state
    expect((await iam('GET', '/agents?all=1', { token: P.bob.session })).body['agents'].find((a: { id: string }) => a.id === id).state).toBe('removed')
  })
})

// ── 9 ─────────────────────────────────────────────────────────────────────────

describe('9. a transfer', () => {
  it('kills the old token, and a new one acts with the new owner\'s standing under the new owner\'s name', async () => {
    const moved = await iam('POST', `/agents/${agent.id}/transfer`, { token: P.bob.session, body: { to: P.carol.handle } })
    expect(moved.status).toBe(200)
    expect(moved.body['agent']).toMatchObject({ owner_id: P.carol.id, actor: `agent:dev@${P.carol.handle}` })
    expect((await cust('GET', '/customers', { token: agent.secret, org: 'acme' })).status).toBe(401)
    expect((await iam('GET', '/agents', { token: P.bob.session })).body['agents'].map((a: { name: string }) => a.name)).not.toContain('dev')

    const issued = await iam('POST', `/agents/${agent.id}/tokens`, { token: P.carol.session, body: { name: 'carols', access: 'write', org_id: A.id } })
    expect(issued.status).toBe(201)
    const secret = issued.body['secret']
    // carol is a viewer in acme: the agent reads, and cannot write — her standing, not bob's
    expect((await cust('GET', '/customers', { token: secret, org: 'acme' })).status).toBe(200)
    const write = await cust('POST', '/customers', { token: secret, org: 'acme', body: { name: 'Epsilon' } })
    expect(write.status).toBe(403)
    expect(write.body).toMatchObject({ permission: 'customer.write' })
    expect((await rawFor(A.id).query('customers', {})).rows.map((r) => r['name'])).not.toContain('Epsilon')

    const exchanged = await auth('POST', '/exchange-key', { body: { token: secret } })
    expect(decode(exchanged.body['token'])).toMatchObject({
      sub: agent.id, kind: 'agent', actor: `agent:dev@${P.carol.handle}`, on_behalf_of: `user:${P.carol.id}`, org_id: A.id,
    })
    expect(await org('POST', '/authz/check', { token: secret, body: { app: 'e2eapp', action: 'doc.read', scope_id: A.id } }).then((r) => r.body)).toMatchObject({ allowed: true, role: 'viewer' })
    // the old token does not come back when the agent comes home
    expect((await iam('POST', `/agents/${agent.id}/transfer`, { token: P.carol.session, body: { to: P.bob.handle } })).status).toBe(200)
    expect((await cust('GET', '/customers', { token: agent.secret, org: 'acme' })).status).toBe(401)
  })
})

// ── 10 ────────────────────────────────────────────────────────────────────────

let machine = { id: '', secret: '' }
describe('10. a machine: an organization key', () => {
  it('reads, cannot write, is nobody elsewhere, cannot manage the organization, and a deny_kinds action refuses it', async () => {
    const made = await iam('POST', '/orgs/acme/keys', { token: P.dan.session, body: { name: 'ci', role: 'member', access: 'read' } })
    expect(made.status).toBe(201)
    expect(made.body['token']).toMatchObject({ type: 'machine', user_id: null, org_id: A.id })
    machine = { id: made.body['token'].id, secret: made.body['secret'] }

    expect((await cust('GET', '/customers', { token: machine.secret, org: 'acme' })).body['customers'].length).toBeGreaterThan(0)
    const write = await cust('POST', '/customers', { token: machine.secret, org: 'acme', body: { name: 'Machine Co' } })
    expect(write.status).toBe(403)
    expect(write.body).toMatchObject({ permission: 'customer.write' })
    expect((await cust('GET', '/customers', { token: machine.secret, org: 'globex' })).status).toBe(403)
    expect((await org('GET', `/authz/role?scope=${B.id}`, { token: machine.secret })).body).toEqual({ role: 'none' })
    expect((await org('GET', `/authz/role?scope=${A.id}`, { token: machine.secret })).body).toEqual({ role: 'member', via: { scope_id: A.id, scope_kind: 'org' } })

    // cannot manage the organization through org-service, and is not a person anywhere
    expect((await org('POST', '/orgs/acme/members', { token: machine.secret, body: { user_id: P.eve.id, role: 'owner' } })).status).toBe(403)
    expect((await org('GET', '/orgs/acme/members', { token: machine.secret })).status).toBe(403)
    expect((await org('PATCH', '/orgs/acme', { token: machine.secret, body: { name: 'Hijacked' } })).status).toBe(403)
    expect((await org('GET', '/orgs/acme', { token: P.ada.session })).body['org'].name).toBe('Acme')
    expect((await iam('POST', '/agents', { token: machine.secret, body: { name: 'sneaky' } })).status).toBe(403)
    expect((await iam('POST', '/orgs/acme/keys', { token: machine.secret, body: { name: 'more', role: 'admin' } })).status).toBe(403)

    const check = (token: string, action: string) => org('POST', '/authz/check', { token, body: { app: 'e2eapp', action, scope_id: A.id } }).then((r) => r.body)
    expect(await check(machine.secret, 'doc.nomachine')).toMatchObject({ allowed: false, reason: 'kind_not_allowed' })
    expect(await check(P.dan.session, 'doc.nomachine')).toMatchObject({ allowed: true })
    expect(await check(machine.secret, 'doc.read')).toMatchObject({ allowed: true, role: 'member' })
    expect(await check(machine.secret, 'doc.session')).toMatchObject({ allowed: false, reason: 'session_only' })
    // the key, listed by iam, is the organization's and not anyone's own
    expect((await iam('GET', '/tokens', { token: P.dan.session })).body['tokens']).toEqual([])
  })
})

// ── 11 ────────────────────────────────────────────────────────────────────────

describe('11. the legacy narrowed token', () => {
  it('reads as its person and is refused `requires: session`', async () => {
    const ex = await auth('POST', '/exchange', { token: P.bob.session, body: { org_id: A.id } })
    expect(ex.status).toBe(200)
    const narrowed = ex.body['token'] as string
    expect(decode(narrowed)).toMatchObject({ sub: P.bob.id, type: 'assistant', org_id: A.id })
    expect(decode(narrowed)).not.toHaveProperty('kind')

    const read = await cust('GET', '/customers', { token: narrowed, org: 'acme' })
    expect(read.status).toBe(200)
    expect(read.body['customers'].length).toBeGreaterThan(0)
    const check = (token: string) => org('POST', '/authz/check', { token, body: { app: 'e2eapp', action: 'doc.session', scope_id: A.id } }).then((r) => r.body)
    expect(await check(narrowed)).toMatchObject({ allowed: false, reason: 'session_only' })
    expect(await check(P.bob.session)).toMatchObject({ allowed: true })
    // and it cannot change who is in the organization (the gap this closes)
    expect((await org('POST', '/orgs/acme/members', { token: narrowed, body: { user_id: P.eve.id, role: 'owner' } })).status).toBe(403)
    expect((await org('GET', '/orgs/globex', { token: narrowed })).status).toBe(404)
    expect((await cust('GET', '/customers', { token: narrowed, org: 'globex' })).status).toBe(403)
  })
})

// ── 12 ────────────────────────────────────────────────────────────────────────

describe('12. revocation, with the exchange memory on and off', () => {
  it('ON: a revoked token works until the realm token expires; then it is refused', async () => {
    delete process.env['AUTH_EXCHANGE_CACHE']
    resetAuthExchange()
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const issued = await iam('POST', '/tokens', { token: P.bob.session, body: { name: 'cached', type: 'user', scopes: ['read'] } })
      const secret = issued.body['secret']
      const id = issued.body['token'].id
      traffic.length = 0
      expect((await cust('GET', '/customers', { token: secret, org: 'acme' })).status).toBe(200)
      expect((await cust('GET', '/customers', { token: secret, org: 'acme' })).status).toBe(200)
      expect(traffic.filter((t) => t.path === '/api/exchange-key')).toHaveLength(1)

      expect((await iam('DELETE', `/tokens/${id}`, { token: P.bob.session })).status).toBe(200)
      // revoked at iam, and still honoured: that is the cost of the memory
      expect((await cust('GET', '/customers', { token: secret, org: 'acme' })).status).toBe(200)
      vi.setSystemTime(Date.now() + 269_000)
      expect((await cust('GET', '/customers', { token: secret, org: 'acme' })).status).toBe(200)
      vi.setSystemTime(Date.now() + 2_000) // 271 s: past 30 s before the realm token's end
      expect((await cust('GET', '/customers', { token: secret, org: 'acme' })).status).toBe(401)
    } finally {
      vi.useRealTimers()
    }
  })

  it('OFF: a revoked token is refused at once', async () => {
    process.env['AUTH_EXCHANGE_CACHE'] = 'off'
    resetAuthExchange()
    const issued = await iam('POST', '/tokens', { token: P.bob.session, body: { name: 'uncached', type: 'user', scopes: ['read'] } })
    const secret = issued.body['secret']
    expect((await cust('GET', '/customers', { token: secret, org: 'acme' })).status).toBe(200)
    await iam('DELETE', `/tokens/${issued.body['token'].id}`, { token: P.bob.session })
    expect((await cust('GET', '/customers', { token: secret, org: 'acme' })).status).toBe(401)
    expect((await org('GET', '/orgs', { token: secret })).status).toBe(401)
  })
})

// ── 13 ────────────────────────────────────────────────────────────────────────

describe('13. garbage is 401 everywhere', () => {
  it('random bwt_, a truncated token, an expired token, another key\'s token, a forged HS256 human', async () => {
    const real = (await iam('POST', '/tokens', { token: P.bob.session, body: { name: 'victim', type: 'user', scopes: ['read'] } })).body['secret'] as string
    const expired = (await iam('POST', '/tokens', { token: P.bob.session, body: { name: 'old', type: 'user', expires_at: Date.now() - 5_000 } })).body['secret'] as string
    const strangerKey = await loadSigningKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string)
    const fromAnotherRealm = await mint(strangerKey, { sub: P.ada.id, type: 'human' }, { issuer: ISSUER, audience: AUDIENCE, expires_in_seconds: 600 })
    const forged = hs256({ sub: P.ada.id, type: 'human', kind: 'human', via: 'session' }, 'a-secret-the-attacker-made-up-123456', 600)
    const forgedWithKnown = hs256({ sub: P.ada.id, type: 'human' }, 'test-secret-32-chars-long-enough!', 600)
    const noneAlg = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify({ sub: P.ada.id, type: 'human', exp: Math.floor(Date.now() / 1000) + 600 })).toString('base64url')}.`
    const garbage: Array<[string, string]> = [
      ['random bwt_', `bwt_${randomBytes(24).toString('base64url')}`], ['bwt_ alone', 'bwt_'], ['truncated', real.slice(0, -4)], ['extended', `${real}00`],
      ['expired', expired], ['another key', fromAnotherRealm], ['forged HS256', forged], ['forged HS256, a known test secret', forgedWithKnown], ['alg none', noneAlg], ['junk', 'not-a-token'],
    ]
    for (const [name, token] of garbage) {
      for (const [where, res] of [
        ['customers', await cust('GET', '/customers', { token, org: 'acme' })], ['org', await org('GET', '/orgs', { token })], ['iam', await iam('GET', '/me', { token })],
      ] as const) {
        expect(res.status, `${name} at ${where}`).toBe(401)
        expect(res.text, `${name} at ${where}`).not.toContain('eyJ')
      }
      expect((await auth('POST', '/exchange-key', { body: { token } })).status, `${name} at auth`).toBe(401)
    }
    // none of it wrote anything
    expect((await rawFor(A.id).query('customers', {})).rows.every((r) => r['name'] !== 'Hijacked')).toBe(true)
    // the real one was untouched by all that and still works
    expect((await cust('GET', '/customers', { token: real, org: 'acme' })).status).toBe(200)
  })
})

// ── 14 ────────────────────────────────────────────────────────────────────────

describe('14. who the events say wrote them', () => {
  it('the actor and the audit envelope of the customer events: a person, the same person by token, an agent, a machine', async () => {
    // a write-capable key, so a machine writes something
    const key = await iam('POST', '/orgs/acme/keys', { token: P.dan.session, body: { name: 'ci-write', role: 'member', access: 'write' } })
    expect((await cust('POST', '/customers', { token: key.body['secret'], org: 'acme', body: { name: 'Machine Co' } })).status).toBe(201)
    // a fresh agent of bob's writes one too (the first agent has been handed around)
    const ag = (await iam('POST', '/agents', { token: P.bob.session, body: { name: 'writer' } })).body['agent']
    const agToken = await iam('POST', `/agents/${ag.id}/tokens`, { token: P.bob.session, body: { name: 't', access: 'write', org_id: A.id } })
    expect((await cust('POST', '/customers', { token: agToken.body['secret'], org: 'acme', body: { name: 'Agent Co' } })).status).toBe(201)

    type Ev = { type: string; actor: string; correlationId?: string; payload: { name: string }; metadata?: { audit?: Record<string, unknown> } }
    const events = ((await rawFor(A.id).readAll({ limit: 10_000 })) as unknown as Ev[]).filter((e) => e.type === 'CustomerCreated')
    const byName = (name: string) => events.find((e) => e.payload.name === name)!
    // The request id is minted per request; what it must be is the event's own correlation id.
    const envelope = (ev: Ev, want: Record<string, unknown>) => {
      expect(ev.correlationId).toMatch(/^[0-9a-f-]{36}$/)
      expect(ev.metadata?.audit).toEqual({ ...want, client: 'api', org_id: A.id, request_id: ev.correlationId })
    }

    const person = byName('Acme Ltd')
    expect(person.actor).toBe(`user:${P.ada.id}`)
    envelope(person, { kind: 'human', actor: `user:${P.ada.id}`, actor_id: P.ada.id, via: 'session' })

    const throughToken = byName('Beta GmbH')
    expect(throughToken.actor).toBe(`user:${P.bob.id}`)
    envelope(throughToken, { kind: 'human', actor: `user:${P.bob.id}`, actor_id: P.bob.id, via: 'token', credential_id: rwToken.id })

    const agent = byName('Agent Co')
    expect(agent.actor).toBe(`agent:writer@${P.bob.handle}`)
    envelope(agent, {
      kind: 'agent', actor: `agent:writer@${P.bob.handle}`, actor_id: ag.id, via: 'token',
      on_behalf_of: `user:${P.bob.id}`, credential_id: agToken.body['token'].id,
    })

    const machine = byName('Machine Co')
    expect(machine.actor).toBe(`machine:ci-write@${A.id}`)
    envelope(machine, { kind: 'machine', actor: `machine:ci-write@${A.id}`, actor_id: key.body['token'].id, via: 'key', credential_id: key.body['token'].id })

    // The same four, as /changes tells a follower.
    const feed = (await cust('GET', '/changes', { token: P.ada.session, org: 'acme' })).body['changes'] as Array<{ actor: string; id: string }>
    expect(feed.filter((c) => c.actor.startsWith('agent:')).map((c) => c.actor)).toContain(`agent:writer@${P.bob.handle}`)
    process.stdout.write(`[e2e] customer-event actors: ${JSON.stringify({ person: person.actor, token: throughToken.actor, agent: agent.actor, machine: machine.actor })}\n`)
  })
})

// ── what the unit tests could not show ───────────────────────────────────────

describe('15. what the first run showed, now refused', () => {
  it('an API token never goes past the first service: no inner call carries a bwt_ in Authorization (auth\'s /exchange-key takes it in the body)', async () => {
    // the whole run so far: every scenario above, and the probes below add to it
    expect(bwtOnward).toEqual([])
    // a route that used to forward the header by hand (iam → org-service), with nothing remembered for ada
    const t = (await iam('POST', '/tokens', { token: P.ada.session, body: { name: 'ada-rw', type: 'user', scopes: ['read', 'write'] } })).body['secret'] as string
    traffic.length = 0
    const r = await iam('GET', '/orgs/acme/keys', { token: t })
    const toOrg = traffic.filter((x) => x.host === 'org.test' && x.path.startsWith('/api/authz'))
    expect(r.status).toBe(200)
    expect(toOrg.length).toBeGreaterThan(0)
    for (const x of toOrg) expect(x.authorization).not.toContain('bwt_')
    expect(bwtOnward).toEqual([])
    // and one request to iam is one exchange (it used to be four with the memory off)
    expect(traffic.filter((x) => x.path === '/api/exchange-key')).toHaveLength(1)
  })

  it('iam: a person\'s API token does not ride the answer their session was just given (memory at its default)', async () => {
    const tok = (await iam('POST', '/tokens', { token: P.dan.session, body: { name: 'dan-rw2', type: 'user', scopes: ['read', 'write'] } })).body['secret'] as string
    // dan's session has just asked iam about acme's keys, so iam remembers his permissions for the session
    expect((await iam('GET', '/orgs/acme/keys', { token: P.dan.session })).status).toBe(200)
    const viaToken = await iam('POST', '/orgs/acme/keys', { token: tok, body: { name: 'smuggled', role: 'member' } })
    expect(viaToken.status).toBe(403)
    expect(viaToken.body['error']).toBe('forbidden')
    // the session itself is still allowed, and the token is refused again however often it asks
    expect((await iam('POST', '/orgs/acme/keys', { token: tok, body: { name: 'smuggled', role: 'member' } })).status).toBe(403)
    expect((await iam('GET', '/orgs/acme/keys', { token: P.dan.session })).body['keys'].map((k: { name: string }) => k.name)).not.toContain('smuggled')
    // an agent of the same person is not the session either
    const ag = (await iam('POST', '/agents', { token: P.dan.session, body: { name: 'probe' } })).body['agent']
    const agSecret = (await iam('POST', `/agents/${ag.id}/tokens`, { token: P.dan.session, body: { name: 't', access: 'write', org_id: A.id } })).body['secret']
    expect((await iam('POST', '/orgs/acme/keys', { token: agSecret, body: { name: 'by-agent', role: 'member' } })).status).toBe(403)
    expect((await iam('POST', '/orgs/acme/keys', { token: P.dan.session, body: { name: 'by-session', role: 'member' } })).status).toBe(201)
  })

  it('customers: a read-only token does not inherit what the session was just allowed (permission cache ON, 15 s)', async () => {
    const cachedCall = async (token: string, method: string, path: string, body?: unknown) =>
      customersCached.fetch(new Request(`http://customers.test/api${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-org-id': 'acme' }, ...(body ? { body: JSON.stringify(body) } : {}) }))
    const ro = (await iam('POST', '/tokens', { token: P.bob.session, body: { name: 'ro2', type: 'user', scopes: ['read'] } })).body['secret'] as string
    const agent2 = (await iam('POST', '/agents', { token: P.bob.session, body: { name: 'cacheprobe' } })).body['agent']
    const agentRead = (await iam('POST', `/agents/${agent2.id}/tokens`, { token: P.bob.session, body: { name: 'r', access: 'read', org_id: A.id } })).body['secret']
    // the session fills the cache with read AND write…
    expect((await cachedCall(P.bob.session, 'GET', '/customers')).status).toBe(200)
    expect((await cachedCall(P.bob.session, 'POST', '/customers', { name: 'By Session' })).status).toBe(201)
    // …the read-only token and a read-only agent of the same person do not get it
    for (const token of [ro, agentRead]) {
      const res = await cachedCall(token, 'POST', '/customers', { name: 'Smuggled' })
      expect(res.status).toBe(403)
      expect(await res.json()).toMatchObject({ permission: 'customer.write' })
      expect((await cachedCall(token, 'GET', '/customers')).status).toBe(200)
    }
    const names = (await rawFor(A.id).query('customers', {})).rows.map((r) => r['name'])
    expect(names).toContain('By Session')
    expect(names).not.toContain('Smuggled')
    // and the other way round: what the token was told is not the session's
    expect((await cachedCall(P.bob.session, 'POST', '/customers', { name: 'By Session 2' })).status).toBe(201)
  })

  it('iam verifies tokens for auth-service only (IAM_VERIFY_CALLERS): another service is refused', async () => {
    const svc = (await auth('POST', '/service-token', { body: { client_id: 'customers', client_secret: CLIENT_SECRETS.customers } })).body['token']
    const tok = (await iam('POST', '/tokens', { token: P.ada.session, body: { name: 'verify-probe', type: 'user' } })).body['secret']
    expect((await call('iam.test', 'POST', '/_/tokens/verify', { token: svc, body: { token: tok } })).status).toBe(403)
    // …while the exchange, which is auth-service asking, works throughout this run
    expect((await auth('POST', '/exchange-key', { body: { token: tok } })).status).toBe(200)
  })

  it('the first-hop rule held for the whole run', () => {
    expect(bwtOnward).toEqual([])
  })
})

// ── 16 ────────────────────────────────────────────────────────────────────────

describe('16. a person removes their account, and their agent goes with them', () => {
  it('the agent wrote a customer; after the removal its next write is 401, and the person is in no organization', async () => {
    const frank = await signIn('frank')
    // a member of acme, so the agent has something to write into
    expect((await org('POST', '/orgs/acme/members', { token: P.ada.session, body: { user_id: frank.id, role: 'member' } })).status).toBe(201)
    const ag = (await iam('POST', '/agents', { token: frank.session, body: { name: 'scribe' } })).body['agent']
    const tok = await iam('POST', `/agents/${ag.id}/tokens`, { token: frank.session, body: { name: 't', access: 'write', org_id: A.id } })
    const secret = tok.body['secret'] as string
    expect((await cust('POST', '/customers', { token: secret, org: 'acme', body: { name: 'Scribe Co' } })).status).toBe(201)

    const removed = await iam('DELETE', '/me', { token: frank.session })
    expect(removed.status).toBe(200)

    // the agent is nobody now: auth-service's exchange asks iam, which says no
    for (const [where, res] of [
      ['customers', await cust('POST', '/customers', { token: secret, org: 'acme', body: { name: 'After' } })],
      ['iam', await iam('GET', '/me', { token: secret })],
      ['auth', await auth('POST', '/exchange-key', { body: { token: secret } })],
    ] as const) expect(res.status, where).toBe(401)
    expect((await rawFor(A.id).query('customers', {})).rows.map((r) => r['name'])).not.toContain('After')

    // the person: old session refused by iam, no longer a member of anything, handle and id still resolve
    const again = await iam('GET', '/me', { token: frank.session })
    expect(again.status).toBe(401)
    expect(again.body['error']).toBe('account_removed')
    const members = (await org('GET', '/orgs/acme/members', { token: P.ada.session })).body['members'] as Array<{ user_id: string }>
    expect(members.map((m) => m.user_id)).not.toContain(frank.id)
    const svc = await auth('POST', '/service-token', { body: { client_id: 'auth-service', client_secret: CLIENT_SECRETS['auth-service'] } })
    const gone = await call('iam.test', 'GET', `/api/users/lookup?id=${frank.id}`, { token: svc.body['token'] })
    expect(gone.body['user']).toEqual({ id: frank.id, name: null, email: null, handle: 'frank', state: 'removed' })

    // what was written says who: the agent's removal by frank's session, the memberships by iam
    const iamEvents = (await rawFor('iam').readAll({ limit: 10_000 })) as unknown as Array<{ type: string; actor: string; streamId: string; payload: Record<string, unknown> }>
    expect(iamEvents.find((e) => e.type === 'AgentRemoved' && e.streamId === ag.id)).toMatchObject({ actor: `user:${frank.id}`, payload: { reason: 'owner_removed' } })
    const orgEvents = (await rawFor('org').readAll({ limit: 10_000 })) as unknown as Array<{ type: string; actor: string; payload: Record<string, unknown> }>
    expect(orgEvents.find((e) => e.type === 'MemberRemoved' && e.payload['reason'] === 'account_removed')).toMatchObject({ actor: 'service:iam' })
  })
})

// ── 17 ────────────────────────────────────────────────────────────────────────

const CUST_FB_ASK = { client_id: 'customers', audience: 'foldbase' }

describe('17. customers\' foldbase token comes from auth: with its client secret, and with a key pair', () => {
  it('the first customers asked with its client secret, for audience foldbase; its token says sub customers, aud foldbase, five minutes', async () => {
    expect(handlers().custOrg.tokens!.method).toBe('client_secret')
    expect(custFbMode['secret']).toBe('auth')
    expect(custFbLog['secret']).toEqual(['customers-service: foldbase token from auth-service (audience foldbase, client_secret)'])
    // it asked at boot (the projections), with the secret, and everything in 1–16 was read and written with it
    const asks = serviceTokenAsks.filter((a) => a['client_id'] === 'customers' && a['audience'] === 'foldbase')
    expect(asks.length).toBeGreaterThanOrEqual(1)
    expect(asks[0]).toEqual({ ...CUST_FB_ASK, client_secret: CLIENT_SECRETS.customers, expires_in: 300 })
    const claims = decode(await handlers().custOrg.tokens!.for('foldbase')())
    expect(claims).toMatchObject({ sub: 'customers', type: 'service', aud: 'foldbase', iss: ISSUER })
    expect(claims['exp'] - claims['iat']).toBeLessThanOrEqual(300)
  })

  it('the second customers proves itself with a signed assertion (no secret sent), then reads and writes the same foldbase', async () => {
    expect(handlers().custKeyOrg.tokens!.method).toBe('private_key_jwt')
    expect(custFbMode['key']).toBe('auth')
    expect(custFbLog['key']).toEqual(['customers-service: foldbase token from auth-service (audience foldbase, private_key_jwt)'])
    // it booted not ready, registered its projections with its own foldbase token, and is ready
    expect(readyBefore).toBe(false)
    expect(readyRegistered).toBe(true)
    expect((await call('customers-key.test', 'GET', '/readyz')).status).toBe(200)
    expect((await call('customers-key.test', 'GET', '/healthz')).body).toEqual({ ok: true, service: 'customers-service', ready: true })
    const before = serviceTokenAsks.length
    const inA = (await rawFor(A.id).query('customers', {})).rows.length
    // bob writes through the key-pair customers; the record is in the same organization's tenant, and both read it
    const made = await custKey('POST', '/customers', { token: P.bob.session, org: 'acme', body: { name: 'Key Pair Co' } })
    expect(made.status).toBe(201)
    expect((await rawFor(A.id).query('customers', {})).rows).toHaveLength(inA + 1)
    expect((await custKey('GET', `/customers/${made.body['customer'].id}`, { token: P.bob.session, org: 'acme' })).body['customer']['name']).toBe('Key Pair Co')
    expect((await cust('GET', `/customers/${made.body['customer'].id}`, { token: P.bob.session, org: 'acme' })).body['customer']['name']).toBe('Key Pair Co')

    // asked once, at boot (the projections), with the assertion; the token is cached, so nothing new since
    expect(serviceTokenAsks.slice(before).filter((a) => a['client_id'] === 'customers' && a['audience'] === 'foldbase')).toEqual([])
    const asks = serviceTokenAsks.filter((a) => a['client_id'] === 'customers' && a['audience'] === 'foldbase' && 'client_assertion' in a)
    expect(asks).toHaveLength(1)
    expect(asks[0]).toMatchObject({ ...CUST_FB_ASK, client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer' })
    expect(asks[0]!['client_secret']).toBeUndefined()
    expect(JSON.stringify(asks)).not.toContain(CLIENT_SECRETS.customers)
    expect(decode(asks[0]!['client_assertion'] as string)).toMatchObject({ iss: 'customers', sub: 'customers', aud: ISSUER })
    expect(decode(await handlers().custKeyOrg.tokens!.for('foldbase')())).toMatchObject({ sub: 'customers', type: 'service', aud: 'foldbase', iss: ISSUER })
  })
})

// ── 18 ────────────────────────────────────────────────────────────────────────

describe('18. foldbase takes only a foldbase-audience token from auth', () => {
  const asking = async (token: string) => new FoldBase({ baseUrl: fbBase, token, tenant: A.id }).withAuth({ uid: 'e2e', role: 'admin' }).query('customers', {}).then(() => 200, (e: { status?: number }) => e.status ?? 0)

  it('a realm-audience token from the same auth, for the same client, is refused; so is an HS256 token; the foldbase one reads', async () => {
    const realmToken = await handlers().custOrg.tokens!()
    expect(decode(realmToken)).toMatchObject({ sub: 'customers', type: 'service', aud: AUDIENCE, iss: ISSUER })
    expect(await asking(realmToken)).toBe(401)
    expect(await asking(P.bob.session)).toBe(401)
    expect(await asking(hs256({ sub: 'customers', type: 'service' }, 'any-secret-at-all-32-characters!!'))).toBe(401)
    expect(await asking(await handlers().custOrg.tokens!.for('foldbase')())).toBe(200)
    expect(fbLog()).not.toMatch(/JWT_SECRET \(deprecated\)/)
  })
})

// ── 19 ────────────────────────────────────────────────────────────────────────

describe('19. service callers (ADR 0013 D6), with real service tokens from auth', () => {
  const notListed = () => (console.warn as unknown as { mock: { calls: unknown[][] } }).mock.calls
    .map((c) => String(c[0])).filter((l) => l.includes('service_call_not_listed')).map((l) => JSON.parse(l) as Record<string, unknown>)
  const tokenOf = async (client_id: 'stripe' | 'e2eapp') =>
    (await auth('POST', '/service-token', { body: { client_id, client_secret: CLIENT_SECRETS[client_id] } })).body['token'] as string

  it('stripe, listed, writes and reads as itself with nothing logged; a service not listed is allowed and logged, then refused under ENFORCE_SERVICE_ACTIONS=1', async () => {
    const stripe = await tokenOf('stripe')
    const other = await tokenOf('e2eapp')
    const seen = notListed().length
    const made = await cust('POST', '/customers', { token: stripe, org: A.id, body: { name: 'From Stripe', external_id: 'cus_e2e_stripe' } })
    expect(made.status).toBe(201)
    expect((await cust('GET', '/customers/cus_e2e_stripe', { token: stripe, org: A.id })).status).toBe(200)
    expect(notListed().slice(seen)).toEqual([])

    // stage 1: an unlisted caller still reads, and the line names it
    expect((await cust('GET', '/customers', { token: other, org: A.id })).status).toBe(200)
    expect(notListed().slice(seen)).toEqual([{ level: 'warn', event: 'service_call_not_listed', service: 'customers', caller: 'e2eapp', action: 'customer.read', route: 'GET /api/customers', org_id: A.id, enforced: false }])
    // nobody archives as a service
    expect((await cust('DELETE', `/customers/${made.body['customer'].id}`, { token: stripe, org: A.id })).status).toBe(204)
    expect((await cust('POST', `/customers/${made.body['customer'].id}/restore`, { token: stripe, org: A.id })).status).toBe(200)
    expect(notListed().slice(seen).slice(1).map((l) => [l['caller'], l['action']])).toEqual([['stripe', 'customer.archive'], ['stripe', 'customer.archive']])

    process.env['ENFORCE_SERVICE_ACTIONS'] = '1'
    try {
      const refused = await cust('GET', '/customers', { token: other, org: A.id })
      expect(refused.status).toBe(403)
      expect(refused.body).toMatchObject({ error: 'forbidden', reason: 'service_not_allowed', permission: 'customer.read' })
      expect((await cust('DELETE', `/customers/${made.body['customer'].id}`, { token: stripe, org: A.id })).status).toBe(403)
      expect((await cust('PATCH', '/customers/cus_e2e_stripe', { token: stripe, org: A.id, body: { email: 'billing@stripe.e2e.test' } })).status).toBe(200)
      // people are untouched by it
      expect((await cust('GET', '/customers', { token: P.bob.session, org: 'acme' })).status).toBe(200)
    } finally { delete process.env['ENFORCE_SERVICE_ACTIONS'] }
  })
})
