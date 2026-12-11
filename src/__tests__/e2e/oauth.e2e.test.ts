/**
 * MCP sign-in through OAuth, end to end (workspace ADR 0006, phase A): a fake
 * MCP client (Claude Code-like and Claude Desktop-like) does the whole flow of the
 * authorization specification against REAL auth, iam, org and customers apps in one
 * process: discovery, a Client ID Metadata Document client and a Dynamically
 * Registered one, authorize, sign-in, consent, code, token, refresh rotation, reuse
 * killing the chain, the Agents tab revoking the grant, the exchange for the MCP
 * server, and the realm token actually working at customers as the agent.
 */
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { FoldBase } from '../../../../foldbase/clients/ts/dist/index.js'
// @ts-expect-error — plain ESM helper, no types
import { bootServer } from '../../../../foldbase/conformance/harness.mjs'
import type { AddressInfo } from 'node:net'
import { serve, type ServerType } from '@hono/node-server'
import { serviceToken as serviceTokenSource } from '@baseworks/auth/service-token'
import { parseJwtPayload } from '@baseworks/auth/jwt'
import { resetAuthExchange, resetAuthVerifier } from '@baseworks/auth/hono'
import { encodeSession } from '../../../../auth-service/src/lib/cookies.js'
import { createApp as createAuth } from '../../../../auth-service/src/app.js'
import { mintIdentityToken } from '../../../../auth-service/src/lib/mint.js'
import { resetRealm } from '../../../../auth-service/src/lib/realm.js'
import { setClientDocumentFetcher } from '../../../../auth-service/src/lib/oauth/clients.js'
import { createApp as createIam, registerDefinitions as iamDefinitions } from '../../../../iam-service/src/app.js'
import { createApp as createOrg, registerDefinitions as orgDefinitions } from '../../../../org-service/src/app.js'
import { createApp as createCustomers, registerDefinitions as customersDefinitions } from '../../app.js'
import { orgAccess as customersOrgAccess } from '../../lib/org.js'
import { customersFoldbase } from '../../lib/foldbase.js'

const here = dirname(fileURLToPath(import.meta.url))
const ORIGIN = 'https://auth.e2e.test'
/** As behind the gateway: the issuer carries the path auth is published at. */
const ISSUER = `${ORIGIN}/v1/auth`
const AUDIENCE = 'e2e-realm'
const MCP = 'https://mcp.e2e.test/mcp'
const CLAUDE_CODE = 'https://claude.ai/oauth/claude-code-client-metadata'
/** The agent the person picks under "This connection works as" (auth-service 2.8.0): not the client's name, so it cannot be mistaken for the connection. */
const WORKS_AS = 'bookkeeper'
const CLAUDE_DESKTOP_CB = 'https://claude.ai/api/mcp/auth_callback'
const CLIENT_SECRETS = { 'auth-service': 'a-' + randomBytes(8).toString('hex'), customers: 'c-' + randomBytes(8).toString('hex'), mcp: 'm-' + randomBytes(8).toString('hex'), 'e2e-services': 'e-' + randomBytes(8).toString('hex') }

const savedEnv = { ...process.env }
const realFetch = globalThis.fetch
let fbStop: () => Promise<void>
let fbBase = ''
/** The test's own foldbase token source: client `e2e-services`, audience `foldbase`, asked of auth (ADR 0013). */
let testFbToken: () => Promise<string>
let authServer: ServerType | undefined
let apps: Record<string, { fetch: (r: Request) => Response | Promise<Response> }>
let lines: string[] = []

/**
 * The gateway, as the Caddyfile does it: `/v1/auth/*` to auth's `/api/*`, `/auth/*` to its `/ui/*`, and the RFC 8414
 * path-insertion address `/.well-known/oauth-authorization-server/v1/auth` to auth's own metadata route.
 */
function gateway(req: Request): Request {
  const u = new URL(req.url)
  if (u.hostname !== 'auth.e2e.test') return req
  let path = u.pathname
  if (path === '/.well-known/oauth-authorization-server/v1/auth') path = '/api/.well-known/oauth-authorization-server'
  else if (path.startsWith('/v1/auth/')) path = `/api/${path.slice('/v1/auth/'.length)}`
  else if (path.startsWith('/auth/')) path = `/ui/${path.slice('/auth/'.length)}`
  u.pathname = path
  return new Request(u, req)
}
const router = (async (input: string | URL | Request, init?: RequestInit) => {
  const req = gateway(new Request(input as never, init))
  const app = apps?.[new URL(req.url).hostname]
  return app ? app.fetch(req) : realFetch(input as never, init)
}) as typeof fetch

const rawFor = (tenant: string) => new FoldBase({ baseUrl: fbBase, token: testFbToken, tenant }).withAuth({ uid: 'e2e', role: 'admin' })
const audited = () => lines.join('').split('\n').filter(Boolean).flatMap((l) => { try { const o = JSON.parse(l); return o?.audit === 1 ? [o as Record<string, any>] : [] } catch { return [] } })

interface Res { status: number; body: Record<string, any>; text: string; headers: Headers }
async function call(host: string, method: string, path: string, o: { token?: string; cookie?: string; json?: unknown; form?: Record<string, string>; org?: string; headers?: Record<string, string> } = {}): Promise<Res> {
  const headers: Record<string, string> = { ...(o.headers ?? {}) }
  if (o.token) headers['authorization'] = `Bearer ${o.token}`
  if (o.cookie) headers['cookie'] = o.cookie
  if (o.org) headers['x-org-id'] = o.org
  let body: string | undefined
  if (o.json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(o.json) }
  if (o.form) { headers['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(o.form).toString() }
  const res = await router(`https://${host}${path}`, { method, headers, ...(body !== undefined ? { body } : {}), redirect: 'manual' })
  const text = await res.text()
  let parsed: Record<string, any> = {}
  try { parsed = JSON.parse(text) } catch { /* html or empty */ }
  return { status: res.status, body: parsed, text, headers: res.headers }
}
const auth = (m: string, p: string, o?: Parameters<typeof call>[3]) => call('auth.e2e.test', m, `/v1/auth${p}`, o)
const iam = (m: string, p: string, o?: Parameters<typeof call>[3]) => call('iam.e2e.test', m, `/api${p}`, o)
const org = (m: string, p: string, o?: Parameters<typeof call>[3]) => call('org.e2e.test', m, `/api${p}`, o)
const cust = (m: string, p: string, o?: Parameters<typeof call>[3]) => call('customers.e2e.test', m, `/api${p}`, o)
const claims = (jwt: string) => parseJwtPayload(jwt) as Record<string, any>
const pkce = () => { const verifier = randomBytes(32).toString('base64url'); return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') } }
const serviceToken = async (name: string) => (await mintIdentityToken({ sub: name, type: 'service', expires_in_seconds: 60 }))!

interface Person { id: string; handle: string; session: string; cookie: string }
async function signIn(name: string): Promise<Person> {
  const synced = await call('iam.e2e.test', 'POST', '/_/sync', { token: await serviceToken('auth-service'), json: { subject: `sub-${name}`, issuer: 'https://idp.e2e.test', email: `${name}@e2e.test`, name } })
  const id = synced.body['user'].id as string
  const session = (await mintIdentityToken({ sub: id, type: 'human', expires_in_seconds: 3600 }))!
  const me = await iam('GET', '/me', { token: session })
  const cookie = `oidc_session=${encodeSession({ is_authenticated: true, subject: 's', email: `${name}@e2e.test`, name, issuer: 'i', expires_at: Math.floor(Date.now() / 1000) + 3600, user_id: id } as never, process.env)}`
  return { id, handle: me.body['user'].handle, session, cookie }
}

const P = {} as Record<'ada' | 'bob', Person>
let ACME = { id: '', slug: 'acme' }
let GLOBEX = { id: '', slug: 'globex' }

beforeAll(async () => {
  const pem = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
  Object.assign(process.env, {
    AUTH_SIGNING_KEY: Buffer.from(pem).toString('base64'), AUTH_ISSUER: ISSUER, AUTH_AUDIENCE: AUDIENCE, APP_PUBLIC_URL: ORIGIN, AUTH_API_PATH: '/v1/auth', AUTH_UI_PATH: '/auth',
    AUTH_SERVICE_CLIENTS: Object.entries(CLIENT_SECRETS).map(([k, v]) => `${k}:${v}`).join(','),
    // customers and the test's own client ask auth for foldbase tokens (ADR 0013): foldbase has no secret
    AUTH_SERVICE_AUDIENCES: 'foldbase=customers,e2e-services',
    AUTH_JWKS_URI: `${ISSUER}/.well-known/jwks.json`, AUTH_URL: ISSUER,
    IAM_SERVICE_URL: 'https://iam.e2e.test', ORG_SERVICE_URL: 'https://org.e2e.test', AUTH_MCP_RESOURCES: MCP,
    ORG_ROLE_CACHE_SECONDS: '0', CUSTOMERS_PERMISSION_CACHE_SECONDS: '0', AUTH_EXCHANGE_CACHE: 'off', CUSTOMERS_SERVICE_CLIENT_SECRET: CLIENT_SECRETS.customers,
  })
  delete process.env['JWT_SECRET']
  for (const k of ['FOLDBASE_TOKEN', 'BASEWORKS_TOKEN', 'FOLDBASE_JWT_SECRET', 'SERVICE_PRIVATE_KEY', 'ENFORCE_SERVICE_ACTIONS', 'SERVICE_CALLERS']) delete process.env[k]
  resetRealm(); resetAuthVerifier(); resetAuthExchange()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => { lines.push(String(chunk)); return true }) as never)
  vi.stubGlobal('fetch', router)

  // auth-service, also on a real local port: foldbase (a Go process) fetches its JWKS there and takes nothing else (ADR 0013)
  const authApp = createAuth({ kv: new (class { m = new Map<string, string>(); async get(k: string) { return this.m.get(k) ?? null } async set(k: string, v: string) { this.m.set(k, v) } async del(k: string) { this.m.delete(k) } })() as never })
  authServer = await new Promise<ServerType>((ok) => { const s = serve({ fetch: authApp.fetch, port: 0, hostname: '127.0.0.1' }, () => ok(s)) })
  apps = { 'auth.e2e.test': authApp }
  const es = await bootServer({ cmd: './bin/foldbase', dir: resolve(here, '../../../../foldbase/go'), env: {
    FOLDBASE_AUTH: 'service-jwt', FOLDBASE_JWT_ISSUER: ISSUER, FOLDBASE_REQUIRE_JWKS: '1', FOLDBASE_JWT_SECRET: '', JWT_SECRET: '',
    FOLDBASE_JWKS_URI: `http://127.0.0.1:${(authServer.address() as AddressInfo).port}/api/.well-known/jwks.json`,
  } })
  fbBase = es.base; fbStop = es.stop
  testFbToken = serviceTokenSource({ auth_url: ISSUER, client_id: 'e2e-services', client_secret: CLIENT_SECRETS['e2e-services'], audience: 'foldbase', fetch: router })
  const fbFor = (tenant: string) => new FoldBase({ baseUrl: fbBase, token: testFbToken, tenant })
  const iamFb = fbFor('iam'); await iamDefinitions(iamFb)
  const orgFb = fbFor('org'); await orgDefinitions(orgFb)
  // customers as index.ts wires it: no FOLDBASE_TOKEN, its foldbase token from auth on its own client secret
  const custOrg = customersOrgAccess('https://org.e2e.test', process.env, router)
  const custFb = customersFoldbase(custOrg.tokens, { ...process.env, FOLDBASE_SERVICE_URL: fbBase }, () => {}).fb
  await customersDefinitions(custFb)
  apps = {
    'auth.e2e.test': authApp,
    'iam.e2e.test': createIam(iamFb, { org: null }),
    'org.e2e.test': createOrg(orgFb),
    'customers.e2e.test': createCustomers(custFb, 'https://org.e2e.test', { org: custOrg }),
  }
  await custOrg.register()
  P.ada = await signIn('ada'); P.bob = await signIn('bob')
  ACME = { ...ACME, id: (await org('POST', '/orgs', { token: P.ada.session, json: { name: 'Acme', slug: 'acme' } })).body['org'].id }
  GLOBEX = { ...GLOBEX, id: (await org('POST', '/orgs', { token: P.ada.session, json: { name: 'Globex', slug: 'globex' } })).body['org'].id }
}, 90_000)

afterAll(async () => {
  setClientDocumentFetcher(null)
  vi.unstubAllGlobals(); vi.restoreAllMocks()
  process.env = { ...savedEnv }
  resetRealm(); resetAuthVerifier(); resetAuthExchange()
  await fbStop?.()
  await new Promise<void>((r) => (authServer ? authServer.close(() => r()) : r()))
})

/** Claude Code's published metadata document, served by the test as claude.ai would serve it. */
const claudeCodeDocument = () => setClientDocumentFetcher(async (url) => {
  if (url !== CLAUDE_CODE) throw new Error(`unexpected fetch ${url}`)
  return { json: { client_id: CLAUDE_CODE, client_name: 'Claude Code', redirect_uris: ['http://localhost/callback', 'http://127.0.0.1/callback'], token_endpoint_auth_method: 'none' }, headers: { 'cache-control': 'max-age=3600' } }
})

interface Flow { code: string; verifier: string; redirect_uri: string; client_id: string; page: string }
/** The client side of the spec: authorize, the person signs in and answers the consent, the redirect carries the code. */
async function authorize(who: Person, client_id: string, redirect_uri: string, o: { org?: string; access?: string; send_resource?: boolean; scope?: string; decision?: string; works_as?: string } = {}): Promise<Flow> {
  const p = pkce()
  const q = new URLSearchParams({
    response_type: 'code', client_id, redirect_uri, code_challenge: p.challenge, code_challenge_method: 'S256', state: 'state-' + randomBytes(4).toString('hex'),
    scope: o.scope ?? 'read write offline_access', ...(o.send_resource === false ? {} : { resource: MCP }),
  })
  const page = await auth('GET', `/authorize?${q}`, { cookie: who.cookie })
  expect(page.status, page.text.slice(0, 200)).toBe(200)
  const req = /name="req" value="([^"]+)"/.exec(page.text)![1]!
  const done = await auth('POST', '/authorize', { cookie: who.cookie, form: { req, decision: o.decision ?? 'approve', org_id: o.org ?? ACME.id, access: o.access ?? 'write', new_agent: o.works_as ?? WORKS_AS } })
  expect(done.status).toBe(302)
  const to = new URL(done.headers.get('location')!)
  expect(to.searchParams.get('iss')).toBe(ISSUER)
  expect(to.searchParams.get('state')).toBe(q.get('state'))
  return { code: to.searchParams.get('code') ?? '', verifier: p.verifier, redirect_uri, client_id, page: page.text }
}
const exchangeCode = (f: Flow, extra: Record<string, string> = {}) =>
  auth('POST', '/token', { form: { grant_type: 'authorization_code', client_id: f.client_id, code: f.code, code_verifier: f.verifier, redirect_uri: f.redirect_uri, resource: MCP, ...extra } })
const refresh = (client_id: string, refresh_token: string) => auth('POST', '/token', { form: { grant_type: 'refresh_token', client_id, refresh_token } })

describe('1. discovery', () => {
  it('the metadata says what Claude Code and Claude Desktop need', async () => {
    // RFC 8414 path insertion: the issuer has a path, so the document is at the host root with that path after it.
    const r = await call('auth.e2e.test', 'GET', '/.well-known/oauth-authorization-server/v1/auth')
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({
      issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: `${ISSUER}/token`, registration_endpoint: `${ISSUER}/register`,
      code_challenge_methods_supported: ['S256'], client_id_metadata_document_supported: true, authorization_response_iss_parameter_supported: true,
    })
    expect(r.body['token_endpoint_auth_methods_supported']).toContain('none')
    expect(r.body['scopes_supported']).toContain('offline_access')
    const jwks = await call('auth.e2e.test', 'GET', r.body['jwks_uri'].replace('https://auth.e2e.test', ''))
    expect(jwks.status).toBe(200)
  })
})

describe('2. Claude Code: a CIMD client on a random loopback port', () => {
  let t: Record<string, any>
  let flow: Flow
  it('signs in, is asked once, and gets a code on the port it chose', async () => {
    claudeCodeDocument()
    const port = 20000 + Math.floor(Math.random() * 40000)
    flow = await authorize(P.ada, CLAUDE_CODE, `http://localhost:${port}/callback`)
    expect(flow.code).toBeTruthy()
    expect(flow.page).toContain('Claude Code')
    expect(flow.page).toContain(`agent:claude-code@${P.ada.handle}`)
    expect(flow.page).toContain('Acme')
    expect(flow.page).toContain('Globex')
    expect(flow.page).toContain('This application runs on your own computer')
  })

  it('the code becomes a one-hour MCP-audience token and a refresh token', async () => {
    const res = await exchangeCode(flow)
    expect(res.status).toBe(200)
    t = res.body
    const c = claims(t['access_token'])
    expect(c).toMatchObject({
      iss: ISSUER, aud: MCP, kind: 'agent', via: 'oauth', actor: `agent:claude-code@${P.ada.handle}`, on_behalf_of: `user:${P.ada.id}`,
      org_id: ACME.id, access: ['read', 'write'], client_id: CLAUDE_CODE, client: 'mcp',
    })
    expect(c['exp'] - c['iat']).toBe(3600)
    expect(t['refresh_token']).toMatch(/^bwr_/)
  })

  it('the connection is Ada\'s, with its client, on her Agents tab and on her account page; it works as the agent she chose', async () => {
    const agents = (await iam('GET', '/agents', { token: P.ada.session })).body['agents'] as Array<Record<string, any>>
    // auth-service 2.8.0: a connection never works as itself; the consent page names the agent it works as
    expect(agents).toEqual([
      expect.objectContaining({ client_id: CLAUDE_CODE, client_name: 'Claude Code', actor: `agent:claude-code@${P.ada.handle}` }),
      expect.objectContaining({ name: WORKS_AS, client_id: null, actor: `agent:${WORKS_AS}@${P.ada.handle}`, default_for: [expect.objectContaining({ client_id: CLAUDE_CODE })] }),
    ])
    const page = await call('iam.e2e.test', 'GET', '/ui/agents', { cookie: `oidc_token=${P.ada.session}` })
    // iam-service 0.12.2: the connection is listed under Connections by its client's name, the agent says whose default it is
    expect(page.text).toContain('<h2>Connections</h2>')
    expect(page.text).toMatch(new RegExp(`<span class="name">Claude Code</span><div class="sub"><code>agent:claude-code@${P.ada.handle}</code>`))
    expect(page.text).toContain('Default agent of: Claude Code')
    const tokens = (await iam('GET', `/agents/${agents[0]!['id']}/tokens`, { token: P.ada.session })).body['tokens']
    expect(tokens).toEqual([expect.objectContaining({ type: 'oauth', org_id: ACME.id, scopes: ['read', 'write'] })])
  })

  it('the MCP server exchanges it for a realm token, and that token works at customers: the agent writes, and the event says so', async () => {
    const ex = await auth('POST', '/token', {
      token: await serviceToken('mcp'),
      form: { grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange', subject_token: t['access_token'], subject_token_type: 'urn:ietf:params:oauth:token-type:access_token' },
    })
    expect(ex.status).toBe(200)
    expect(claims(ex.body['access_token'])['aud']).toBe(AUDIENCE)
    const made = await cust('POST', '/customers', { token: ex.body['access_token'], org: 'acme', json: { name: 'Via MCP Ltd' } })
    expect(made.status, made.text).toBe(201)
    const ev = ((await rawFor(ACME.id).readAll({ limit: 1000 })) as unknown as Array<{ type: string; actor: string; metadata?: { audit?: Record<string, unknown> }; payload: { name?: string } }>)
      .find((e) => e.type === 'CustomerCreated' && e.payload.name === 'Via MCP Ltd')!
    // the write is the chosen agent's, with the connection in `act` (auth-service 2.8.0)
    expect(ev.actor).toBe(`agent:${WORKS_AS}@${P.ada.handle}`)
    expect(ev.metadata?.audit).toMatchObject({ kind: 'agent', via: 'oauth', on_behalf_of: `user:${P.ada.id}`, org_id: ACME.id, act: `agent:claude-code@${P.ada.handle}` })
    // and read-only things work, while a different organization is closed to it (bound to acme)
    expect((await cust('GET', '/customers', { token: ex.body['access_token'], org: 'acme' })).status).toBe(200)
    expect((await cust('GET', '/customers', { token: ex.body['access_token'], org: 'globex' })).status).toBe(403)
  })

  it('the MCP-audience token itself is no realm token: customers refuses it', async () => {
    expect((await cust('GET', '/customers', { token: t['access_token'], org: 'acme' })).status).toBe(401)
  })

  it('the refresh token rotates', async () => {
    const r1 = await refresh(CLAUDE_CODE, t['refresh_token'])
    expect(r1.status).toBe(200)
    expect(r1.body['refresh_token']).not.toBe(t['refresh_token'])
    const r2 = await refresh(CLAUDE_CODE, r1.body['refresh_token'])
    expect(r2.status).toBe(200)
    expect(claims(r2.body['access_token'])['credential_id']).toBe(claims(t['access_token'])['credential_id'])
    t = { ...r2.body, spent: [t['refresh_token'], r1.body['refresh_token']] }
  })

  it('a spent refresh token used again kills the whole chain, the newest included', async () => {
    const reuse = await refresh(CLAUDE_CODE, t['spent'][0])
    expect(reuse.status).toBe(400)
    expect(reuse.body['error']).toBe('invalid_grant')
    expect((await refresh(CLAUDE_CODE, t['refresh_token'])).status).toBe(400)
    expect((await iam('GET', `/agents/${claims(t['access_token'])['sub']}/tokens`, { token: P.ada.session })).body['tokens']).toEqual([])
    expect(audited().some((o) => o['event'] === 'oauth_token' && o['step'] === 'refresh_reuse_detected' && o['client_id'] === CLAUDE_CODE)).toBe(true)
  })

  it('asked again for the same thing: the agent is reused, and a loopback client still sees the page', async () => {
    claudeCodeDocument()
    const p = pkce()
    const q = new URLSearchParams({ response_type: 'code', client_id: CLAUDE_CODE, redirect_uri: 'http://localhost:31000/callback', code_challenge: p.challenge, code_challenge_method: 'S256', state: 's', scope: 'read write offline_access', resource: MCP })
    // the grant was revoked by the reuse above, so this is a new consent (one agent per client per person)
    const page = await auth('GET', `/authorize?${q}`, { cookie: P.ada.cookie })
    expect(page.status).toBe(200)
    const req = /name="req" value="([^"]+)"/.exec(page.text)![1]!
    const done = await auth('POST', '/authorize', { cookie: P.ada.cookie, form: { req, decision: 'approve', org_id: ACME.id, access: 'write', new_agent: WORKS_AS } })
    const code = new URL(done.headers.get('location')!).searchParams.get('code')!
    const tok = await exchangeCode({ code, verifier: p.verifier, redirect_uri: 'http://localhost:31000/callback', client_id: CLAUDE_CODE, page: '' })
    expect(tok.status).toBe(200)
    // the connection and the agent it works as, both reused: no third agent
    expect(((await iam('GET', '/agents', { token: P.ada.session })).body['agents'] as Array<{ name: string }>).map((a) => a.name)).toEqual(['claude-code', WORKS_AS])
    // identical to a live grant, but a LOOPBACK redirect is a program on this computer that anything can claim to be:
    // it always sees the page, with what was chosen last time selected
    const again = await auth('GET', `/authorize?${q}`, { cookie: P.ada.cookie })
    expect(again.status).toBe(200)
    expect(again.headers.get('location')).toBeNull()
    expect(again.text).toMatch(new RegExp(`<option value="${ACME.id}" selected>`))
  })
})

describe('3. Claude Desktop: a Dynamically Registered client with an https callback', () => {
  let client_id = ''
  let t: Record<string, any>
  it('registers (RFC 7591)', async () => {
    const r = await auth('POST', '/register', { json: { client_name: 'Claude', redirect_uris: [CLAUDE_DESKTOP_CB, 'https://claude.com/api/mcp/auth_callback'], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] } })
    expect(r.status).toBe(201)
    client_id = r.body['client_id']
    expect(client_id).toMatch(/^bwc_/)
  })

  it('is asked for Globex, read only; the access token says so', async () => {
    const flow = await authorize(P.ada, client_id, CLAUDE_DESKTOP_CB, { org: GLOBEX.id, access: 'read', scope: 'read' })
    expect(flow.page).toContain('<strong>claude.ai</strong>')
    expect(flow.page).not.toContain('This application runs on your own computer')
    expect(flow.page).not.toContain('Read and write')
    const res = await exchangeCode(flow)
    expect(res.status).toBe(200)
    t = res.body
    expect(claims(t['access_token'])).toMatchObject({ actor: `agent:claude@${P.ada.handle}`, org_id: GLOBEX.id, access: ['read'], client_id })
  })

  it('a read-only agent reads at customers and is refused a write', async () => {
    const ex = await auth('POST', '/token', { token: await serviceToken('mcp'), form: { grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange', subject_token: t['access_token'], subject_token_type: 'urn:ietf:params:oauth:token-type:access_token' } })
    expect((await cust('GET', '/customers', { token: ex.body['access_token'], org: 'globex' })).status).toBe(200)
    const w = await cust('POST', '/customers', { token: ex.body['access_token'], org: 'globex', json: { name: 'Nope' } })
    expect(w.status).toBe(403)
  })

  it('the person revokes it on the Agents tab: the refresh token is dead at once', async () => {
    const c = claims(t['access_token'])
    expect((await refresh(client_id, t['refresh_token'])).status).toBe(200)
    const del = await iam('DELETE', `/agents/${c['sub']}/tokens/${c['credential_id']}`, { token: P.ada.session })
    expect(del.status).toBe(200)
    expect((await refresh(client_id, t['refresh_token'])).status).toBe(400)
  })

  it('a client that comes back to an https address, asking for what was agreed, is not asked again by a person in one organization or none: a code at once', async () => {
    const p = pkce()
    const q = new URLSearchParams({ response_type: 'code', client_id, redirect_uri: CLAUDE_DESKTOP_CB, code_challenge: p.challenge, code_challenge_method: 'S256', state: 's', scope: 'read', resource: MCP })
    // Bob is in no organization: agree once, then it is remembered
    const first = await authorize(P.bob, client_id, CLAUDE_DESKTOP_CB, { access: 'read', scope: 'read' })
    expect((await exchangeCode(first)).status).toBe(200)
    const again = await auth('GET', `/authorize?${q}`, { cookie: P.bob.cookie })
    expect(again.status).toBe(302)
    expect(new URL(again.headers.get('location')!).origin).toBe('https://claude.ai')
    expect(new URL(again.headers.get('location')!).searchParams.get('code')).toBeTruthy()
  })

  it('a person in two organizations is always shown the page when the client comes back, with the organization chosen last selected', async () => {
    const p = pkce()
    const q = new URLSearchParams({ response_type: 'code', client_id, redirect_uri: CLAUDE_DESKTOP_CB, code_challenge: p.challenge, code_challenge_method: 'S256', state: 's', scope: 'read', resource: MCP })
    // the grant above was revoked by the Agents tab: agree once more; auth-service 2.8.1 remembers it, but does not skip the page
    // for Ada, who is in two organizations and must be able to pick the other one when she reconnects
    const first = await authorize(P.ada, client_id, CLAUDE_DESKTOP_CB, { org: GLOBEX.id, access: 'read', scope: 'read' })
    expect((await exchangeCode(first)).status).toBe(200)
    const again = await auth('GET', `/authorize?${q}`, { cookie: P.ada.cookie })
    expect(again.status).toBe(200)
    expect(again.headers.get('location')).toBeNull()
    expect(again.text).toMatch(new RegExp(`<option value="${GLOBEX.id}" selected>`))
  })

  it('RFC 7009 revoke also ends a grant', async () => {
    const flow = await authorize(P.ada, client_id, CLAUDE_DESKTOP_CB, { org: GLOBEX.id, access: 'read' })
    const tok = (await exchangeCode(flow)).body
    expect((await auth('POST', '/revoke', { form: { token: tok['refresh_token'], client_id } })).status).toBe(200)
    expect((await refresh(client_id, tok['refresh_token'])).status).toBe(400)
  })
})

describe('4. what must be refused', () => {
  const base = () => { const p = pkce(); return { p, params: { response_type: 'code', client_id: CLAUDE_CODE, redirect_uri: 'http://localhost:41000/callback', code_challenge: p.challenge, code_challenge_method: 'S256', state: 'x', resource: MCP } as Record<string, string> } }
  const ask = (params: Record<string, string>) => auth('GET', `/authorize?${new URLSearchParams(params)}`, { cookie: P.bob.cookie })

  it('a wrong redirect_uri: an error page, nothing sent anywhere', async () => {
    claudeCodeDocument()
    const r = await ask({ ...base().params, redirect_uri: 'https://evil.example/callback' })
    expect(r.status).toBe(400)
    expect(r.headers.get('location')).toBeNull()
    const r2 = await ask({ ...base().params, redirect_uri: 'http://localhost:41000/elsewhere' })
    expect(r2.status).toBe(400)
  })

  it('a missing PKCE challenge, or plain: refused to the client', async () => {
    claudeCodeDocument()
    for (const over of [{ code_challenge: '' }, { code_challenge_method: 'plain' }]) {
      const { params } = base()
      const r = await ask({ ...params, ...over })
      expect(new URL(r.headers.get('location')!).searchParams.get('error')).toBe('invalid_request')
    }
  })

  it('a wrong resource: invalid_target', async () => {
    claudeCodeDocument()
    const r = await ask({ ...base().params, resource: 'https://evil.example/mcp' })
    expect(new URL(r.headers.get('location')!).searchParams.get('error')).toBe('invalid_target')
  })

  it('a code is refused at another resource, works once with the right verifier, and not twice', async () => {
    claudeCodeDocument()
    const flow = await authorize(P.bob, CLAUDE_CODE, 'http://localhost:42000/callback', { scope: 'read', access: 'read' })
    const wrong = await exchangeCode(flow, { resource: 'https://evil.example/mcp' })
    expect(wrong.status).toBe(400)
    expect(wrong.body['error']).toBe('invalid_target')
    expect((await exchangeCode(flow)).status).toBe(200)
    const twice = await exchangeCode(flow)
    expect(twice.status).toBe(400)
    expect(twice.body['error']).toBe('invalid_grant')
  })

  it('a loopback registration does not let another host through', async () => {
    claudeCodeDocument()
    for (const uri of ['http://localhost.evil.test:5/callback', 'http://127.0.0.2:5/callback', 'http://[::1]:5/callback']) {
      expect((await ask({ ...base().params, redirect_uri: uri })).status, uri).toBe(400)
    }
  })
})

describe('5. a person with no organization, and a code that must be used once', () => {
  it('Bob (in none) is shown no organization chooser and the grant has no org_id', async () => {
    claudeCodeDocument()
    const p = pkce()
    const q = new URLSearchParams({ response_type: 'code', client_id: CLAUDE_CODE, redirect_uri: 'http://localhost:43000/callback', code_challenge: p.challenge, code_challenge_method: 'S256', state: 'b', scope: 'read write', resource: MCP })
    const page = await auth('GET', `/authorize?${q}`, { cookie: P.bob.cookie })
    expect(page.status).toBe(200)
    expect(page.text).toContain('You are not in an organization yet')
    const req = /name="req" value="([^"]+)"/.exec(page.text)![1]!
    const done = await auth('POST', '/authorize', { cookie: P.bob.cookie, form: { req, decision: 'approve', access: 'write', new_agent: WORKS_AS } })
    const code = new URL(done.headers.get('location')!).searchParams.get('code')!
    const f: Flow = { code, verifier: p.verifier, redirect_uri: 'http://localhost:43000/callback', client_id: CLAUDE_CODE, page: '' }
    expect((await exchangeCode(f, { code_verifier: pkce().verifier })).status).toBe(400)
    expect((await exchangeCode(f)).status).toBe(400) // burned by the wrong verifier
    const ok = await authorize(P.bob, CLAUDE_CODE, 'http://localhost:43001/callback', { scope: 'read write', access: 'write', send_resource: false })
    const t = await exchangeCode(ok, { resource: '' })
    expect(t.status).toBe(200)
    expect(claims(t.body['access_token'])).not.toHaveProperty('org_id')
  })

  it('an organization that is not one of the person\'s is refused on the consent form', async () => {
    claudeCodeDocument()
    const p = pkce()
    const q = new URLSearchParams({ response_type: 'code', client_id: CLAUDE_CODE, redirect_uri: 'http://localhost:44000/callback', code_challenge: p.challenge, code_challenge_method: 'S256', state: 'c', scope: 'read write', resource: MCP })
    const page = await auth('GET', `/authorize?${q}`, { cookie: P.ada.cookie })
    // Ada has a live grant for acme/write after section 2, so she may be shown no page; use a scope that is new
    expect([200, 302]).toContain(page.status)
    if (page.status === 200) {
      const req = /name="req" value="([^"]+)"/.exec(page.text)![1]!
      const done = await auth('POST', '/authorize', { cookie: P.ada.cookie, form: { req, decision: 'approve', org_id: 'org-she-is-not-in', access: 'read', new_agent: WORKS_AS } })
      expect(done.status).toBe(400)
    }
  })
})

describe('6. what the client sent, for the record', () => {
  it('logs whether resource was sent, per request, and no secret', async () => {
    const withResource = audited().filter((o) => o['event'] === 'oauth_authorize' && o['step'] === 'consent_shown')
    expect(withResource.length).toBeGreaterThan(0)
    // The fake Claude Code in section 2 sent resource; one request in section 7 does not.
    claudeCodeDocument()
    const p = pkce()
    const q = new URLSearchParams({ response_type: 'code', client_id: CLAUDE_CODE, redirect_uri: 'http://localhost:45000/callback', code_challenge: p.challenge, code_challenge_method: 'S256', state: 'n', scope: 'read' })
    await auth('GET', `/authorize?${q}`, { cookie: P.bob.cookie })
    const last = audited().filter((o) => o['event'] === 'oauth_authorize').at(-1)!
    expect(last['resource_sent']).toBe('no')
    expect(last['resource']).toBe(MCP) // defaulted: the realm has one MCP URL
    process.stderr.write(`[oauth-e2e] resource sent by the fake Claude Code: ${withResource.map((o) => o['resource_sent']).join(',')}; omitted → defaulted to ${last['resource']}\n`)
    const out = lines.join('')
    expect(out).not.toMatch(/bwr_[A-Za-z0-9_-]{8,}/)
    expect(out).not.toMatch(/eyJ[A-Za-z0-9_-]{8,}\./)
  })
})

describe('7. two MCP servers: the realm\'s and a product\'s', () => {
  const QUILLPATH = 'https://quillpath.e2e.test/v1/mcp'
  const EX = 'urn:ietf:params:oauth:grant-type:token-exchange'
  const asMcp = async (subject: string, resource?: string) => auth('POST', '/token', {
    token: await serviceToken('mcp'),
    form: { grant_type: EX, subject_token: subject, subject_token_type: 'urn:ietf:params:oauth:token-type:access_token', ...(resource ? { resource } : {}) },
  })

  it('a token made for the product\'s server is refused by the exchange as the realm\'s, and the other way round', async () => {
    process.env['AUTH_MCP_RESOURCES'] = `${MCP},${QUILLPATH}`
    try {
      claudeCodeDocument()
      const forProduct = async (resource: string) => {
        const p = pkce()
        const q = new URLSearchParams({ response_type: 'code', client_id: CLAUDE_CODE, redirect_uri: 'http://localhost:47000/callback', code_challenge: p.challenge, code_challenge_method: 'S256', state: 's', scope: 'read', resource })
        const page = await auth('GET', `/authorize?${q}`, { cookie: P.ada.cookie })
        expect(page.status, page.text.slice(0, 200)).toBe(200)
        const req = /name="req" value="([^"]+)"/.exec(page.text)![1]!
        const done = await auth('POST', '/authorize', { cookie: P.ada.cookie, form: { req, decision: 'approve', org_id: GLOBEX.id, access: 'read', new_agent: WORKS_AS } })
        const code = new URL(done.headers.get('location')!).searchParams.get('code')!
        const res = await exchangeCode({ code, verifier: p.verifier, redirect_uri: 'http://localhost:47000/callback', client_id: CLAUDE_CODE, page: '' }, { resource })
        expect(res.status).toBe(200)
        return res.body
      }
      const product = await forProduct(QUILLPATH)
      const realmServer = await forProduct(MCP)
      expect(claims(product['access_token'])['aud']).toBe(QUILLPATH)
      expect(claims(realmServer['access_token'])['aud']).toBe(MCP)

      // each exchange, as the server it was made for: a realm token that works
      const ok = await asMcp(product['access_token'], QUILLPATH)
      expect(ok.status).toBe(200)
      expect((await cust('GET', '/customers', { token: ok.body['access_token'], org: 'globex' })).status).toBe(200)
      expect((await asMcp(realmServer['access_token'], MCP)).status).toBe(200)

      // …and as the OTHER server: refused
      for (const [token, as] of [[product['access_token'], MCP], [realmServer['access_token'], QUILLPATH]] as const) {
        const r = await asMcp(token, as)
        expect(r.status).toBe(400)
        expect(r.body['error']).toBe('invalid_grant')
      }
      // naming no server when there are several is refused too
      expect((await asMcp(product['access_token'])).status).toBe(400)
      // a client that asks for a server the realm does not know
      const p = pkce()
      const bad = await auth('GET', `/authorize?${new URLSearchParams({ response_type: 'code', client_id: CLAUDE_CODE, redirect_uri: 'http://localhost:47001/callback', code_challenge: p.challenge, code_challenge_method: 'S256', state: 'x', resource: 'https://evil.example/mcp' })}`, { cookie: P.ada.cookie })
      expect(new URL(bad.headers.get('location')!).searchParams.get('error')).toBe('invalid_target')
    } finally {
      process.env['AUTH_MCP_RESOURCES'] = MCP
    }
  })
})
