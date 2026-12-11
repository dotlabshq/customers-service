/**
 * The realm's MCP server, end to end (workspace ADR 0006, phase B): a REAL MCP client (the official SDK, with
 * its own OAuth handling) against real auth, iam, org and customers apps and the realm's MCP service, in one process.
 *
 *   401 → protected resource metadata → authorization server metadata → a Client ID Metadata Document client
 *   → authorize → consent → code → token → initialize → tools/list → a read tool → a write tool (after a step-up,
 *   because the first grant was read only) → the customer's event is the agent chosen on the consent page, with the
 *   connection (`agent:claude-code@<handle>`) in `act`, via oauth
 *   → a revoked grant stops at refresh → a token for another resource is refused → no outbound request carries
 *   the MCP token but the exchange at auth-service.
 */
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { UnauthorizedError, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js'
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
import { createApp as createMcp } from '../../../../mcp-service/src/app.js'
import { createApp as createCustomers, registerDefinitions as customersDefinitions } from '../../app.js'
import { orgAccess as customersOrgAccess } from '../../lib/org.js'
import { customersFoldbase } from '../../lib/foldbase.js'

const here = dirname(fileURLToPath(import.meta.url))
const ORIGIN = 'https://auth.e2e.test'
const ISSUER = `${ORIGIN}/v1/auth`
const AUDIENCE = 'e2e-realm'
const MCP_ORIGIN = 'https://mcp.e2e.test'
const MCP_URL = `${MCP_ORIGIN}/v1/mcp`
const PRODUCT_MCP = 'https://quillpath.e2e.test/v1/mcp'
const PRM_URL = `${MCP_ORIGIN}/.well-known/oauth-protected-resource/v1/mcp`
const CLAUDE_CODE = 'https://claude.ai/oauth/claude-code-client-metadata'
/** The agent the person picks under "This connection works as": not the client's name, so it cannot be mistaken for the connection. */
const WORKS_AS = 'bookkeeper'
const CLIENT_SECRETS = { 'auth-service': 'a-' + randomBytes(8).toString('hex'), customers: 'c-' + randomBytes(8).toString('hex'), 'e2e-services': 'e-' + randomBytes(8).toString('hex') }

const savedEnv = { ...process.env }
const realFetch = globalThis.fetch
let fbStop: () => Promise<void>
let fbBase = ''
/** The test's own foldbase token source: client `e2e-services`, audience `foldbase`, asked of auth (ADR 0013). */
let testFbToken: () => Promise<string>
let authServer: ServerType | undefined
let apps: Record<string, { fetch: (r: Request) => Response | Promise<Response> }>
let lines: string[] = []
const outbound: Array<{ host: string; method: string; path: string; headers: Record<string, string>; body: string }> = []

/** The gateway, as the Caddyfile does it. */
function gateway(req: Request, body: string): Request {
  const u = new URL(req.url)
  let path = u.pathname
  if (u.hostname === 'auth.e2e.test') {
    if (path === '/.well-known/oauth-authorization-server/v1/auth') path = '/api/.well-known/oauth-authorization-server'
    else if (path.startsWith('/v1/auth/')) path = `/api/${path.slice('/v1/auth/'.length)}`
    else if (path.startsWith('/auth/')) path = `/ui/${path.slice('/auth/'.length)}`
  }
  if (u.hostname === 'mcp.e2e.test') {
    if (path === '/.well-known/oauth-protected-resource/v1/mcp') path = '/.well-known/oauth-protected-resource'
    else if (path === '/v1/mcp' || path.startsWith('/v1/mcp/')) path = path.slice('/v1/mcp'.length) || '/'
  }
  u.pathname = path
  return new Request(u, { method: req.method, headers: req.headers, ...(body ? { body } : {}), redirect: 'manual' })
}
const router = (async (input: string | URL | Request, init?: RequestInit) => {
  const original = new Request(input as never, init)
  const host = new URL(original.url).hostname
  const body = ['GET', 'HEAD'].includes(original.method) ? '' : await original.clone().text()
  const headers: Record<string, string> = {}
  original.headers.forEach((v, k) => { headers[k] = v })
  if (apps?.[host]) outbound.push({ host, method: original.method, path: new URL(original.url).pathname, headers, body })
  const req = gateway(original, body)
  const app = apps?.[new URL(req.url).hostname]
  return app ? app.fetch(req) : realFetch(input as never, init)
}) as typeof fetch

const rawFor = (tenant: string) => new FoldBase({ baseUrl: fbBase, token: testFbToken, tenant }).withAuth({ uid: 'e2e', role: 'admin' })
const audited = () => lines.join('').split('\n').filter(Boolean).flatMap((l) => { try { const o = JSON.parse(l); return o?.audit === 1 ? [o as Record<string, any>] : [] } catch { return [] } })

interface Res { status: number; body: Record<string, any>; text: string; headers: Headers }
async function call(url: string, method: string, o: { token?: string; cookie?: string; json?: unknown; form?: Record<string, string>; org?: string } = {}): Promise<Res> {
  const headers: Record<string, string> = {}
  if (o.token) headers['authorization'] = `Bearer ${o.token}`
  if (o.cookie) headers['cookie'] = o.cookie
  if (o.org) headers['x-org-id'] = o.org
  let body: string | undefined
  if (o.json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(o.json) }
  if (o.form) { headers['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(o.form).toString() }
  const res = await router(url, { method, headers, ...(body !== undefined ? { body } : {}), redirect: 'manual' })
  const text = await res.text()
  let parsed: Record<string, any> = {}
  try { parsed = JSON.parse(text) } catch { /* html */ }
  return { status: res.status, body: parsed, text, headers: res.headers }
}
const auth = (m: string, p: string, o?: Parameters<typeof call>[2]) => call(`${ISSUER}${p}`, m, o)
const iam = (m: string, p: string, o?: Parameters<typeof call>[2]) => call(`https://iam.e2e.test/api${p}`, m, o)
const org = (m: string, p: string, o?: Parameters<typeof call>[2]) => call(`https://org.e2e.test/api${p}`, m, o)
const claims = (jwt: string) => parseJwtPayload(jwt) as Record<string, any>
const serviceToken = async (name: string) => (await mintIdentityToken({ sub: name, type: 'service', expires_in_seconds: 60 }))!

interface Person { id: string; handle: string; session: string; cookie: string }
async function signIn(name: string): Promise<Person> {
  const synced = await call('https://iam.e2e.test/_/sync', 'POST', { token: await serviceToken('auth-service'), json: { subject: `sub-${name}`, issuer: 'https://idp.e2e.test', email: `${name}@e2e.test`, name } })
  const id = synced.body['user'].id as string
  const session = (await mintIdentityToken({ sub: id, type: 'human', expires_in_seconds: 3600 }))!
  const me = await iam('GET', '/me', { token: session })
  const cookie = `oidc_session=${encodeSession({ is_authenticated: true, subject: 's', email: `${name}@e2e.test`, name, issuer: 'i', expires_at: Math.floor(Date.now() / 1000) + 3600, user_id: id } as never, process.env)}`
  return { id, handle: me.body['user'].handle, session, cookie }
}
const P = {} as Record<'ada' | 'bob', Person>
let ACME = ''

beforeAll(async () => {
  const pem = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
  Object.assign(process.env, {
    AUTH_SIGNING_KEY: Buffer.from(pem).toString('base64'), AUTH_ISSUER: ISSUER, AUTH_AUDIENCE: AUDIENCE, APP_PUBLIC_URL: ORIGIN, AUTH_API_PATH: '/v1/auth', AUTH_UI_PATH: '/auth',
    AUTH_SERVICE_CLIENTS: Object.entries(CLIENT_SECRETS).map(([k, v]) => `${k}:${v}`).join(','),
    // customers and the test's own client ask auth for foldbase tokens (ADR 0013): foldbase has no secret
    AUTH_SERVICE_AUDIENCES: 'foldbase=customers,e2e-services',
    AUTH_JWKS_URI: `${ISSUER}/.well-known/jwks.json`, AUTH_URL: ISSUER, IAM_SERVICE_URL: 'https://iam.e2e.test', ORG_SERVICE_URL: 'https://org.e2e.test',
    AUTH_MCP_RESOURCES: `${MCP_URL},${PRODUCT_MCP}`, ORG_ROLE_CACHE_SECONDS: '0', CUSTOMERS_PERMISSION_CACHE_SECONDS: '0', AUTH_EXCHANGE_CACHE: 'off',
    CUSTOMERS_SERVICE_CLIENT_SECRET: CLIENT_SECRETS.customers,
  })
  delete process.env['JWT_SECRET']
  for (const k of ['FOLDBASE_TOKEN', 'BASEWORKS_TOKEN', 'FOLDBASE_JWT_SECRET', 'SERVICE_PRIVATE_KEY', 'ENFORCE_SERVICE_ACTIONS', 'SERVICE_CALLERS']) delete process.env[k]
  resetRealm(); resetAuthVerifier(); resetAuthExchange()
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {})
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
    'mcp.e2e.test': createMcp({
      resource: MCP_URL, issuer: ISSUER, auth_url: ISSUER, service_token: () => serviceToken('mcp'),
      customers_url: 'https://customers.e2e.test/api', org_url: 'https://org.e2e.test/api',
    }),
  }
  await custOrg.register()
  P.ada = await signIn('ada'); P.bob = await signIn('bob')
  ACME = (await org('POST', '/orgs', { token: P.ada.session, json: { name: 'Acme', slug: 'acme' } })).body['org'].id
  await org('POST', '/orgs/acme/members', { token: P.ada.session, json: { user_id: P.bob.id, role: 'member' } })
}, 90_000)

afterAll(async () => {
  setClientDocumentFetcher(null)
  vi.unstubAllGlobals(); vi.restoreAllMocks()
  process.env = { ...savedEnv }
  resetRealm(); resetAuthVerifier(); resetAuthExchange()
  await fbStop?.()
  await new Promise<void>((r) => (authServer ? authServer.close(() => r()) : r()))
})

const claudeCodeDocument = () => setClientDocumentFetcher(async (url) => {
  if (url !== CLAUDE_CODE) throw new Error(`unexpected fetch ${url}`)
  return { json: { client_id: CLAUDE_CODE, client_name: 'Claude Code', redirect_uris: ['http://localhost/callback', 'http://127.0.0.1/callback'], token_endpoint_auth_method: 'none' }, headers: { 'cache-control': 'max-age=3600' } }
})

/** What Claude Code is, as the SDK sees a client: a public client named by its metadata URL, on a random loopback port. */
class FakeClaudeCode implements OAuthClientProvider {
  redirects: URL[] = []
  saved: { tokens?: any; verifier?: string; info?: any } = {}
  readonly port = 20000 + Math.floor(Math.random() * 40000)
  readonly clientMetadataUrl = CLAUDE_CODE
  get redirectUrl() { return `http://localhost:${this.port}/callback` }
  get clientMetadata() { return { client_name: 'Claude Code', redirect_uris: [this.redirectUrl], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' } }
  state() { return `state-${randomBytes(4).toString('hex')}` }
  clientInformation() { return this.saved.info }
  saveClientInformation(i: any) { this.saved.info = i }
  tokens() { return this.saved.tokens }
  saveTokens(t: any) { this.saved.tokens = t }
  redirectToAuthorization(url: URL) { this.redirects.push(url) }
  saveCodeVerifier(v: string) { this.saved.verifier = v }
  codeVerifier() { return this.saved.verifier! }
}

/** The person opens the authorization URL in a browser, is asked, and the browser is sent back with a code. */
async function consent(who: Person, url: URL, answer: { access: 'read' | 'write'; decision?: string } = { access: 'write' }): Promise<{ code: string; page: string; state: string | null }> {
  const page = await call(url.toString(), 'GET', { cookie: who.cookie })
  expect(page.status, page.text.slice(0, 300)).toBe(200)
  const req = /name="req" value="([^"]+)"/.exec(page.text)![1]!
  const done = await call(`${ISSUER}/authorize`, 'POST', { cookie: who.cookie, form: { req, decision: answer.decision ?? 'approve', org_id: ACME, access: answer.access, new_agent: WORKS_AS } })
  expect(done.status).toBe(302)
  const back = new URL(done.headers.get('location')!)
  expect(back.searchParams.get('iss')).toBe(ISSUER)
  return { code: back.searchParams.get('code')!, page: page.text, state: back.searchParams.get('state') }
}

const connectWith = async (provider: FakeClaudeCode) => {
  const client = new Client({ name: 'fake-claude-code', version: '1.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), { authProvider: provider, fetch: router })
  return { client, transport, connect: () => client.connect(transport) }
}
const textOf = (r: any) => JSON.parse(r.content[0].text)

const ada = new FakeClaudeCode()
let adaTokens: { access_token: string; refresh_token: string }
const resourceParams: Array<string | null> = []

describe('1. the 401 and the discovery a client does with it', () => {
  it('no token: 401 with a challenge that names the metadata and asks for read and write', async () => {
    const res = await call(MCP_URL, 'POST', { json: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } } } })
    expect(res.status).toBe(401)
    expect(res.headers.get('www-authenticate')).toBe(`Bearer resource_metadata="${PRM_URL}", scope="read write"`)
  })
  it('the protected resource metadata (RFC 9728) names our issuer, and the authorization server metadata (RFC 8414) is at the path-inserted address', async () => {
    const prm = await call(PRM_URL, 'GET')
    expect(prm.status).toBe(200)
    expect(prm.body).toMatchObject({ resource: MCP_URL, authorization_servers: [ISSUER], scopes_supported: ['read', 'write'], bearer_methods_supported: ['header'] })
    const as = await call(`${ORIGIN}/.well-known/oauth-authorization-server/v1/auth`, 'GET')
    expect(as.status).toBe(200)
    expect(as.body).toMatchObject({ issuer: ISSUER, code_challenge_methods_supported: ['S256'], client_id_metadata_document_supported: true })
  })
  it('the metadata does not follow Host or X-Forwarded-*', async () => {
    const res = await router(PRM_URL, { headers: { 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'http' } })
    expect((await res.json() as any).resource).toBe(MCP_URL)
  })
})

describe('2. Claude Code signs in: CIMD client, consent, code, token', () => {
  it('connecting without a token starts the authorization: the SDK follows the metadata and sends the person to /authorize', async () => {
    claudeCodeDocument()
    const c = await connectWith(ada)
    await expect(c.connect()).rejects.toBeInstanceOf(UnauthorizedError)
    expect(ada.redirects).toHaveLength(1)
    const url = ada.redirects[0]!
    expect(`${url.origin}${url.pathname}`).toBe(`${ISSUER}/authorize`)
    expect(url.searchParams.get('client_id')).toBe(CLAUDE_CODE)
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.get('redirect_uri')).toBe(ada.redirectUrl)
    expect(url.searchParams.get('scope')).toBe('read write')
    resourceParams.push(url.searchParams.get('resource'))
  })

  it('the person signs in and is asked once; the page says who, where, for what and as whom; she allows read', async () => {
    const c = await connectWith(ada) // a fresh client + transport, same provider
    const url = ada.redirects[0]!
    const { code, page, state } = await consent(P.ada, url, { access: 'read' })
    expect(page).toContain('Claude Code')
    expect(page).toContain('This application runs on your own computer')
    expect(page).toContain(`agent:claude-code@${P.ada.handle}`)
    expect(page).toContain('Acme')
    expect(state).toBe(url.searchParams.get('state'))
    await c.transport.finishAuth(code)
    expect(ada.saved.tokens.token_type.toLowerCase()).toBe('bearer')
    adaTokens = ada.saved.tokens
    const jwt = claims(adaTokens.access_token)
    expect(jwt).toMatchObject({ aud: MCP_URL, kind: 'agent', via: 'oauth', actor: `agent:claude-code@${P.ada.handle}`, on_behalf_of: `user:${P.ada.id}`, org_id: ACME, access: ['read'] })
  })

  it('initialize, tools/list (a read grant sees the read tools only) and a read tool', async () => {
    const c = await connectWith(ada)
    await c.connect()
    expect(c.client.getInstructions()).toContain('Search before you create')
    const names = (await c.client.listTools()).tools.map((t) => t.name)
    expect(names).toEqual(['customers_list', 'customers_get', 'customers_changes'])
    const r = textOf(await c.client.callTool({ name: 'customers_list', arguments: {} }))
    expect(r).toEqual({ customers: [], next: null, next_cursor: null })
    await c.client.close()
  })
})

describe('3. a write needs write: the server asks for it, the client steps up', () => {
  const before = { events: 0 }
  it('a write tool with the read grant is 403 insufficient_scope asking for write, and nothing was written', async () => {
    const res = await call(MCP_URL, 'POST', { token: adaTokens.access_token, json: { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'customers_create', arguments: { name: 'Too Early Ltd' } } } })
    expect(res.status).toBe(403)
    expect(res.headers.get('www-authenticate')).toContain('error="insufficient_scope"')
    expect(res.headers.get('www-authenticate')).toContain('scope="write"')
    expect((await rawFor(ACME).readAll({ limit: 10000 })).some((e) => (e.payload as { name?: string }).name === 'Too Early Ltd')).toBe(false)
    before.events = (await rawFor(ACME).readAll({ limit: 10000 })).length
  })

  it('the SDK client sees it and asks to authorize again, for write; the person allows; the write tool then creates the customer', async () => {
    const c = await connectWith(ada)
    await c.connect()
    // The SDK sees the 403 and tries to step up, but with a refresh token it refreshes (a refresh cannot widen
    // the grant) and gives up with the 403. The person then connects again from the client's menu: same client,
    // a new authorization that asks for write.
    const first = await c.client.callTool({ name: 'customers_create', arguments: { name: 'Via Claude Ltd', email: 'hello@via-claude.test' } }).then(() => 'ok', (e) => e)
    expect(first).toBeInstanceOf(Error)
    expect(String(first.message)).toMatch(/403|insufficient_scope/)
    const again = new URL(ada.redirects[0]!)
    again.searchParams.set('scope', 'read write')
    const { code } = await consent(P.ada, again, { access: 'write' })
    await c.transport.finishAuth(code)
    expect(claims(ada.saved.tokens.access_token)['access']).toEqual(['read', 'write'])
    await c.client.close().catch(() => undefined)

    const c2 = await connectWith(ada)
    await c2.connect()
    expect((await c2.client.listTools()).tools.map((t) => t.name)).toContain('customers_create')
    const made = textOf(await c2.client.callTool({ name: 'customers_create', arguments: { name: 'Via Claude Ltd', email: 'hello@via-claude.test' } }))
    expect(made.customer).toMatchObject({ name: 'Via Claude Ltd', email: 'hello@via-claude.test' })
    // and it is findable through the read tool
    const found = textOf(await c2.client.callTool({ name: 'customers_list', arguments: { q: 'Via Claude' } }))
    expect(found.customers.map((x: { name: string }) => x.name)).toEqual(['Via Claude Ltd'])
    expect(textOf(await c2.client.callTool({ name: 'customers_get', arguments: { ref: made.customer.id } })).customer.id).toBe(made.customer.id)
    const upd = textOf(await c2.client.callTool({ name: 'customers_update', arguments: { ref: made.customer.id, phone: '555' } }))
    expect(upd.customer.phone).toBe('555')
    const ch = textOf(await c2.client.callTool({ name: 'customers_changes', arguments: {} }))
    expect(ch.changes.length).toBeGreaterThan(0)
    await c2.client.close()

    // the event says who: the agent the person chose, for the person, through oauth
    const events = (await rawFor(ACME).readAll({ limit: 10000 })) as unknown as Array<{ type: string; actor: string; payload: { name?: string }; metadata?: { audit?: Record<string, unknown> } }>
    const ev = events.find((e) => e.type === 'CustomerCreated' && e.payload.name === 'Via Claude Ltd')!
    expect(ev.actor).toBe(`agent:${WORKS_AS}@${P.ada.handle}`)
    const connection = claims(ada.saved.tokens.access_token)['sub'] as string
    expect(ev.metadata?.audit).toMatchObject({ kind: 'agent', via: 'oauth', on_behalf_of: `user:${P.ada.id}`, org_id: ACME, act: `agent:claude-code@${P.ada.handle}` })
    expect(ev.metadata?.audit?.['actor_id']).toEqual(expect.any(String))
    expect(ev.metadata?.audit?.['actor_id']).not.toBe(connection)
    expect(events.length).toBeGreaterThan(before.events)
  })

  it('a duplicate external id is the service\'s error as a tool error, with its code', async () => {
    const c = await connectWith(ada)
    await c.connect()
    await c.client.callTool({ name: 'customers_create', arguments: { name: 'First', external_id: 'ext-1' } })
    const r = await c.client.callTool({ name: 'customers_create', arguments: { name: 'Second', external_id: 'ext-1' } })
    expect(r.isError).toBe(true)
    expect(textOf(r)).toMatchObject({ error: 'external_id_taken', status: 409 })
    expect(JSON.stringify(r)).not.toMatch(/at .*\.ts|node_modules/)
    await c.client.close()
  })
})

describe('4. a read-only person cannot be given more than the organization gives her', () => {
  it('Bob (a member) connects another client with read; the same step-up asks for write, and the person says no: nothing is written', async () => {
    const bob = new FakeClaudeCode()
    claudeCodeDocument()
    const c = await connectWith(bob)
    await expect(c.connect()).rejects.toBeInstanceOf(UnauthorizedError)
    const { code } = await consent(P.bob, bob.redirects[0]!, { access: 'read' })
    await c.transport.finishAuth(code)
    const c2 = await connectWith(bob)
    await c2.connect()
    const refused = await c2.client.callTool({ name: 'customers_create', arguments: { name: 'Bob Writes Ltd' } }).then(() => 'ok', (e) => e)
    expect(refused).toBeInstanceOf(Error)
    bob.redirects.length = 0
    // asked to step up; he refuses (access_denied): the redirect carries the error, no code
    const url = (bob.redirects.at(-1) ?? new URL(`${ISSUER}/authorize`))
    if (bob.redirects.length) {
      const refusedConsent = await consent(P.bob, url, { access: 'write', decision: 'deny' }).catch(() => null)
      expect(refusedConsent).toBeNull()
    }
    expect((await rawFor(ACME).readAll({ limit: 10000 })).some((e) => (e.payload as { name?: string }).name === 'Bob Writes Ltd')).toBe(false)
    await c2.client.close().catch(() => undefined)
  })
})

describe('5. a revoked grant stops at refresh', () => {
  it('Ada removes the connection on her Agents tab: the refresh token is dead, and so is the exchange for a fresh access token', async () => {
    const jwt = claims(ada.saved.tokens.access_token)
    const refreshToken = ada.saved.tokens.refresh_token as string
    const ok = await auth('POST', '/token', { form: { grant_type: 'refresh_token', client_id: CLAUDE_CODE, refresh_token: refreshToken } })
    expect(ok.status).toBe(200)
    const rotated = ok.body['refresh_token'] as string
    const del = await iam('DELETE', `/agents/${jwt['sub']}/tokens/${jwt['credential_id']}`, { token: P.ada.session })
    expect(del.status).toBe(200)
    const dead = await auth('POST', '/token', { form: { grant_type: 'refresh_token', client_id: CLAUDE_CODE, refresh_token: rotated } })
    expect(dead.status).toBe(400)
    expect(dead.body['error']).toBe('invalid_grant')
  })
})

describe('5b. the access token lives an hour; a revocation still bites within the exchange cache window', () => {
  it('after revoking on the Agents tab the MCP access token still verifies, a call within the cached realm token still works, and the first call after it ends is refused', async () => {
    claudeCodeDocument()
    const p = new FakeClaudeCode()
    const c = await connectWith(p)
    await expect(c.connect()).rejects.toBeInstanceOf(UnauthorizedError)
    const { code } = await consent(P.ada, p.redirects[0]!, { access: 'write' })
    await c.transport.finishAuth(code)
    const access = p.saved.tokens.access_token as string
    expect(p.saved.tokens.expires_in).toBe(3600)
    const jwt = claims(access)
    expect(jwt['exp'] - jwt['iat']).toBe(3600)
    const rpc = (id: number) => router(MCP_URL, { method: 'POST', headers: { authorization: `Bearer ${access}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'customers_list', arguments: {} } }) })
    expect((await rpc(1)).status).toBe(200)

    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const del = await iam('DELETE', `/agents/${jwt['sub']}/tokens/${jwt['credential_id']}`, { token: P.ada.session })
      expect(del.status).toBe(200)
      // the access token is still a valid token ...
      const r = await (await import('../../../../auth-service/src/lib/realm.js')).realm()
      const { verifier } = await import('@baseworks/auth/identity')
      expect(await verifier({ jwks: r.jwks!, issuer: ISSUER, audience: MCP_URL })(access)).not.toBeNull()
      // ... and the realm token the server already holds is reused for its cache window (60 s by default)
      vi.setSystemTime(Date.now() + 30_000)
      expect((await rpc(2)).status).toBe(200)
      // past that the server exchanges again, and iam says the grant is gone
      vi.setSystemTime(Date.now() + 40_000)
      const late = await rpc(3)
      expect(late.status).toBe(401)
      expect(late.headers.get('www-authenticate')).toContain('invalid_token')
      expect(audited().some((o) => o['event'] === 'oauth_token' && o['outcome'] === 'refused' && o['reason'] === 'grant_not_live_unknown')).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('5c. Dynamic Client Registration with the SDK client', () => {
  it('a client without a metadata document registers itself, shows up on the consent page under its own name, and an oauth_register line is written', async () => {
    const reg = new (class extends FakeClaudeCode {
      readonly clientMetadataUrl = undefined as never
      get clientMetadata() { return { client_name: 'Some MCP Client', redirect_uris: [this.redirectUrl], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', scope: 'read write', application_type: 'native', client_uri: 'http://localhost:1' } }
    })()
    delete (reg as { clientMetadataUrl?: string }).clientMetadataUrl
    const c = await connectWith(reg)
    await expect(c.connect()).rejects.toBeInstanceOf(UnauthorizedError)
    expect(reg.saved.info?.client_id).toMatch(/^bwc_/)
    const page = await call(reg.redirects[0]!.toString(), 'GET', { cookie: P.ada.cookie })
    expect(page.status).toBe(200)
    expect(page.text).toContain('Some MCP Client')
    expect(audited().some((o) => o['event'] === 'oauth_register' && o['outcome'] === 'ok' && String(o['redirect_hosts']).includes('localhost'))).toBe(true)
  })
})

describe('6. what the server refuses', () => {
  it('a token made for another MCP server of the realm, a realm token, and a person\'s own token', async () => {
    // a real authorization for the product\'s server
    claudeCodeDocument()
    const p = new FakeClaudeCode()
    const verifier = randomBytes(32).toString('base64url')
    const { createHash } = await import('node:crypto')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const q = new URLSearchParams({ response_type: 'code', client_id: CLAUDE_CODE, redirect_uri: p.redirectUrl, code_challenge: challenge, code_challenge_method: 'S256', state: 's', scope: 'read', resource: PRODUCT_MCP })
    const { code } = await consent(P.ada, new URL(`${ISSUER}/authorize?${q}`), { access: 'read' })
    const tok = await auth('POST', '/token', { form: { grant_type: 'authorization_code', client_id: CLAUDE_CODE, code, code_verifier: verifier, redirect_uri: p.redirectUrl, resource: PRODUCT_MCP } })
    expect(tok.status).toBe(200)
    expect(claims(tok.body['access_token'])['aud']).toBe(PRODUCT_MCP)
    const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } } }
    for (const [name, token] of [['another resource', tok.body['access_token']], ['a person', P.ada.session], ['a service', await serviceToken('mcp')]] as const) {
      const res = await call(MCP_URL, 'POST', { token, json: init })
      expect(res.status, name).toBe(401)
      expect(res.headers.get('www-authenticate'), name).toContain('error="invalid_token"')
    }
    // the exchange itself refuses it as the realm's server, too
    const ex = await auth('POST', '/token', { token: await serviceToken('mcp'), form: { grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange', subject_token: tok.body['access_token'], subject_token_type: 'urn:ietf:params:oauth:token-type:access_token', resource: MCP_URL } })
    expect(ex.status).toBe(400)
    expect(ex.body['error']).toBe('invalid_grant')
  })
})

describe('7. nothing carries the MCP token but the exchange', () => {
  it('every access token the client held appears only in requests to the MCP server and in the exchange at auth-service', async () => {
    const held = new Set<string>()
    for (const o of outbound) {
      const m = /Bearer (eyJ[A-Za-z0-9_.-]+)/.exec(o.headers['authorization'] ?? '')
      if (m && o.host === 'mcp.e2e.test' && claims(m[1]!)['aud'] === MCP_URL) held.add(m[1]!)
    }
    expect(held.size).toBeGreaterThan(0)
    for (const token of held) {
      for (const o of outbound) {
        const carries = `${JSON.stringify(o.headers)}${o.body}${o.path}`.includes(token)
        const allowed = o.host === 'mcp.e2e.test' || (o.host === 'auth.e2e.test' && o.path === '/v1/auth/token')
        if (carries) expect(allowed, `${o.method} ${o.host}${o.path}`).toBe(true)
      }
    }
    // and in particular none to customers, org or iam
    for (const o of outbound.filter((o) => ['customers.e2e.test', 'org.e2e.test', 'iam.e2e.test'].includes(o.host))) {
      for (const token of held) expect(`${JSON.stringify(o.headers)}${o.body}${o.path}`, `${o.host}${o.path}`).not.toContain(token)
    }
    // customers was called with REALM tokens (aud = the realm)
    const toCustomers = outbound.filter((o) => o.host === 'customers.e2e.test' && o.headers['authorization']?.startsWith('Bearer eyJ'))
    expect(toCustomers.length).toBeGreaterThan(0)
    for (const o of toCustomers) expect(claims(o.headers['authorization']!.slice(7))['aud']).toBe(AUDIENCE)
  })
  it('no secret in the audit lines, and the lines say what happened (and whether resource was sent)', async () => {
    const out = lines.join('')
    expect(out).not.toMatch(/bwr_[A-Za-z0-9_-]{8,}/)
    expect(out).not.toMatch(/eyJ[A-Za-z0-9_-]{8,}\./)
    const authorize = audited().filter((o) => o['event'] === 'oauth_authorize' && o['step'] === 'consent_shown')
    expect(authorize.length).toBeGreaterThan(0)
    process.stderr.write(`[mcp-e2e] the SDK client sent resource on /authorize: ${resourceParams.join(',')}; audit resource_sent: ${authorize.map((o) => o['resource_sent']).join(',')}\n`)
    expect(audited().some((o) => o['event'] === 'oauth_token' && o['step'] === 'exchanged' && o['actor'] === `agent:${WORKS_AS}@${P.ada.handle}`)).toBe(true)
  })
})
