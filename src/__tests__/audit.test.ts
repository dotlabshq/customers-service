/**
 * Step 5a (workspace ADR 0004 §6): every event says who caused it. For each
 * write route, each kind of principal that can reach it (a signed-in person,
 * the same person by API token, an agent, an organization's key, a service),
 * the stored event is read back raw and its `actor` and the whole
 * `metadata.audit` are asserted. A read-only credential writes nothing.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { FoldBase } from '@baseworks/foldbase'
import { signHs256Jwt } from '@baseworks/auth/jwt'
import { JWT_SECRET, bootTestFoldBase, fakeOrgService, makeServiceToken, makeTestApp, makeToken, newOrgId, type TestFoldBase } from './setup.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
type Ev = { type: string; actor?: string; payload: Record<string, any>; metadata?: { audit?: Record<string, unknown> }; correlationId?: string }

let fb: TestFoldBase
let app: App
let orgId: string
let restoreOrg: () => void
let reqN = 0
const USER = 'u-ada'

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => {
  orgId = newOrgId()
  app = await makeTestApp(fb, orgId)
  restoreOrg = fakeOrgService({ [orgId]: 'owner' })
})
afterEach(() => restoreOrg())

const sign = (claims: Record<string, unknown>) => signHs256Jwt(claims as never, JWT_SECRET, 3600)
const raw = () => new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: orgId }).withAuth({ uid: 'customers-service', role: 'admin' })
const stream = async (id: string) => (await raw().readStream(id)) as unknown as Ev[]

interface Kind { name: string; token: () => string; actor: () => string; audit: () => Record<string, unknown> }
const KINDS: Kind[] = [
  { name: 'a signed-in person', token: () => makeToken(USER), actor: () => `user:${USER}`,
    audit: () => ({ kind: 'human', actor: `user:${USER}`, actor_id: USER, via: 'session' }) },
  { name: 'the same person by API token', token: () => sign({ sub: USER, type: 'human', kind: 'human', via: 'token', credential_id: 'tok_1', access: ['read', 'write'] }), actor: () => `user:${USER}`,
    audit: () => ({ kind: 'human', actor: `user:${USER}`, actor_id: USER, via: 'token', credential_id: 'tok_1' }) },
  { name: 'an agent', token: () => sign({ sub: 'agt-1', type: 'assistant', kind: 'agent', via: 'token', credential_id: 'tok_2', on_behalf_of: `user:${USER}`, actor: 'agent:dev@ada', access: ['read', 'write'] }), actor: () => 'agent:dev@ada',
    audit: () => ({ kind: 'agent', actor: 'agent:dev@ada', actor_id: 'agt-1', via: 'token', on_behalf_of: `user:${USER}`, credential_id: 'tok_2' }) },
  { name: 'an organization\'s key', token: () => sign({ sub: 'key-1', type: 'service', kind: 'machine', via: 'key', credential_id: 'key-1', org_id: orgId, role: 'member', access: ['read', 'write'] }), actor: () => `machine:key-1@${orgId}`,
    audit: () => ({ kind: 'machine', actor: `machine:key-1@${orgId}`, actor_id: 'key-1', via: 'key', credential_id: 'key-1' }) },
  { name: 'a service', token: () => makeServiceToken('pay-service'), actor: () => 'service:pay-service',
    audit: () => ({ kind: 'service', actor: 'service:pay-service', actor_id: 'pay-service', via: 'client' }) },
]

async function call(method: string, path: string, token: string, body?: unknown) {
  const id = `req-audit-${String(++reqN).padStart(4, '0')}`
  const res = await app.app.fetch(new Request(`http://localhost${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Org-Id': orgId, 'X-Request-Id': id },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }))
  return { res, id, status: res.status }
}
const idOf = async (r: { res: Response }, key: string) => ((await r.res.clone().json()) as Record<string, any>)[key].id as string

describe.each(KINDS)('$name writes', (k) => {
  const want = (req: string) => ({ actor: k.actor(), audit: { ...k.audit(), client: 'api', org_id: orgId, request_id: req } })
  const expectAudit = (ev: Ev, req: string) => {
    const w = want(req)
    expect(ev.actor).toBe(w.actor)
    expect(ev.metadata?.audit).toEqual(w.audit)
    expect(ev.correlationId).toBe(req)
  }

  it('create, update, archive, restore: every event carries the envelope of its own request', async () => {
    const created = await call('POST', '/api/customers', k.token(), { name: 'Acme', email: 'a@acme.test' })
    expect(created.status).toBe(201)
    const id = await idOf(created, 'customer')
    expectAudit((await stream(id))[0]!, created.id)
    expect((await stream(id))[0]!.type).toBe('CustomerCreated')

    const updated = await call('PATCH', `/api/customers/${id}`, k.token(), { name: 'Acme Inc' })
    expect(updated.status).toBe(200)
    expect((await stream(id)).at(-1)!.type).toBe('CustomerUpdated')
    expectAudit((await stream(id)).at(-1)!, updated.id)

    const archived = await call('DELETE', `/api/customers/${id}`, k.token())
    expect(archived.status).toBe(204)
    expect((await stream(id)).at(-1)!.type).toBe('CustomerArchived')
    expectAudit((await stream(id)).at(-1)!, archived.id)

    const restored = await call('POST', `/api/customers/${id}/restore`, k.token())
    expect(restored.status).toBe(200)
    expect((await stream(id)).at(-1)!.type).toBe('CustomerRestored')
    expectAudit((await stream(id)).at(-1)!, restored.id)
  })

  it('link, retitle, unlink: the link stream carries the envelope', async () => {
    const company = await idOf(await call('POST', '/api/customers', k.token(), { name: 'Acme' }), 'customer')
    const person = await idOf(await call('POST', '/api/customers', k.token(), { name: 'Pat', kind: 'person' }), 'customer')
    const linked = await call('POST', `/api/customers/${person}/links`, k.token(), { to: company, title: 'CFO' })
    expect(linked.status).toBe(201)
    const link = await idOf(linked, 'link')
    expect((await stream(link))[0]!.type).toBe('LinkCreated')
    expect((await stream(link))[0]!.payload).toMatchObject({ person_id: person, company_id: company, title: 'CFO' })
    expectAudit((await stream(link))[0]!, linked.id)

    const retitled = await call('PATCH', `/api/customers/${person}/links/${link}`, k.token(), { title: 'CEO' })
    expect(retitled.status).toBe(200)
    expect((await stream(link)).at(-1)!.type).toBe('LinkRetitled')
    expectAudit((await stream(link)).at(-1)!, retitled.id)

    const removed = await call('DELETE', `/api/customers/${person}/links/${link}`, k.token())
    expect(removed.status).toBe(204)
    expect((await stream(link)).at(-1)!.type).toBe('LinkRemoved')
    expectAudit((await stream(link)).at(-1)!, removed.id)
  })
})

describe('what cannot write writes nothing', () => {
  it('a read-only API token, a read-only agent and a viewer\'s key are refused on every write route and the log does not move', async () => {
    restoreOrg()
    restoreOrg = fakeOrgService({ [orgId]: 'viewer' }) // org-service says a viewer may only read
    const before = (await raw().readAll({ limit: 100_000 })).length
    const readers = [
      sign({ sub: USER, type: 'human', kind: 'human', via: 'token', credential_id: 'tok_1', access: ['read'] }),
      sign({ sub: 'agt-1', type: 'assistant', kind: 'agent', via: 'token', on_behalf_of: `user:${USER}`, access: ['read'] }),
      sign({ sub: 'key-1', type: 'service', kind: 'machine', via: 'key', org_id: orgId, role: 'viewer', access: ['read'] }),
    ]
    for (const t of readers) {
      expect((await call('POST', '/api/customers', t, { name: 'No' })).status).toBe(403)
      expect((await call('PATCH', '/api/customers/anything', t, { name: 'No' })).status).toBe(403)
      expect((await call('DELETE', '/api/customers/anything', t)).status).toBe(403)
      expect((await call('POST', '/api/customers/anything/restore', t)).status).toBe(403)
      expect((await call('POST', '/api/customers/anything/links', t, { to: 'x' })).status).toBe(403)
    }
    expect((await raw().readAll({ limit: 100_000 })).length).toBe(before)
  })

  it('a service may not lock a field: refused, and nothing is written', async () => {
    const id = await idOf(await call('POST', '/api/customers', makeToken(USER), { name: 'Acme' }), 'customer')
    const n = (await stream(id)).length
    expect((await call('PATCH', `/api/customers/${id}`, makeServiceToken('pay-service'), { lock: ['name'] })).status).toBe(403)
    expect((await stream(id)).length).toBe(n)
  })
})
