/**
 * 0.9: a lock is a signed-in person's alone; `null` clears a field; an external id is claimed through its own stream so
 * that two writes racing for it cannot both win.
 */
import { createHash } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { FoldBase } from '@baseworks/foldbase'
import { signHs256Jwt } from '@baseworks/auth/jwt'
import { JWT_SECRET, bootTestFoldBase, fakeOrgService, makeServiceToken, makeTestApp, makeToken, newOrgId, type TestFoldBase } from './setup.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
type Ev = { type: string; actor?: string; payload: Record<string, any> }

let fb: TestFoldBase
let app: App
let orgId: string
let restoreOrg: () => void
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

const PERSON = () => makeToken(USER)
const NON_PERSONS: Array<[string, () => string]> = [
  ['an agent (oauth)', () => sign({ sub: 'agt-1', type: 'assistant', kind: 'agent', via: 'oauth', credential_id: 'g1', on_behalf_of: `user:${USER}`, actor: 'agent:claude-code@ada', access: ['read', 'write'] })],
  ['an agent (token)', () => sign({ sub: 'agt-2', type: 'assistant', kind: 'agent', via: 'token', credential_id: 'tok_2', on_behalf_of: `user:${USER}`, actor: 'agent:dev@ada', access: ['read', 'write'] })],
  ['an organization\'s key', () => sign({ sub: 'key-1', type: 'service', kind: 'machine', via: 'key', credential_id: 'key-1', org_id: orgId, role: 'member', access: ['read', 'write'] })],
  ['the person\'s API token', () => sign({ sub: USER, type: 'human', kind: 'human', via: 'token', credential_id: 'tok_1', access: ['read', 'write'] })],
  ['a legacy assistant token', () => sign({ sub: USER, type: 'assistant' })],
  ['a service', () => makeServiceToken('pay-service')],
]

async function call(method: string, path: string, token: string, body?: unknown) {
  const res = await app.app.fetch(new Request(`http://localhost${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Org-Id': orgId },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }))
  const text = await res.text()
  let json: Record<string, any> = {}
  try { json = JSON.parse(text) } catch { /* empty */ }
  return { status: res.status, json }
}
const create = async (body: Record<string, unknown>, token = PERSON()) => {
  const r = await call('POST', '/api/customers', token, body)
  expect(r.status, JSON.stringify(r.json)).toBe(201)
  return r.json['customer'] as Record<string, any>
}
const get = async (ref: string) => (await call('GET', `/api/customers/${ref}`, PERSON())).json['customer'] as Record<string, any>
const patch = (ref: string, body: unknown, token = PERSON()) => call('PATCH', `/api/customers/${ref}`, token, body)

// ── A. only a signed-in person locks ─────────────────────────────────────────

describe('lock and unlock are a signed-in person\'s alone', () => {
  it('a person locks and unlocks', async () => {
    const c = await create({ name: 'Acme' })
    expect((await patch(c['id'], { lock: ['name'] })).status).toBe(200)
    expect((await get(c['id']))['locked_fields']).toEqual(['name'])
    expect((await patch(c['id'], { unlock: ['name'] })).status).toBe(200)
    expect((await get(c['id']))['locked_fields']).toEqual([])
  })

  describe.each(NON_PERSONS)('%s', (_name, token) => {
    it('gets 403 person_only for lock and for unlock, and nothing is written', async () => {
      const c = await create({ name: 'Acme', email: 'a@acme.test' })
      await patch(c['id'], { lock: ['email'] }) // the person's lock, to try to take back
      const before = (await stream(c['id'])).length
      for (const body of [{ lock: ['name'] }, { unlock: ['email'] }, { lock: ['phone'], phone: '1' }, { unlock: ['email'], email: 'x@y.test' }]) {
        const r = await patch(c['id'], body, token())
        expect(r.status, JSON.stringify(body)).toBe(403)
        expect(r.json['error']).toBe('person_only')
      }
      expect((await stream(c['id'])).length).toBe(before)
      expect((await get(c['id']))['locked_fields']).toEqual(['email'])
    })

    it('can still write what is not locked, and a lock named in a create is ignored, not applied', async () => {
      const made = await create({ name: 'By token', lock: ['name'] } as never, token())
      expect(made['locked_fields']).toEqual([])
      expect((await patch(made['id'], { phone: '555' }, token())).status).toBe(200)
    })
  })
})

// ── B. null clears ────────────────────────────────────────────────────────────

describe('null clears a field', () => {
  const FULL = { name: 'Acme', email: 'a@acme.test', phone: '1', website: 'acme.com', tax_id: 'TR1', external_id: 'ext-1', currency: 'EUR', address: { line1: '1 Main', line2: 'Floor 2', city: 'Paris', state: 'IDF', postal_code: '75001', country: 'FR' } }

  it('website, email, phone, tax_id and external_id are cleared (null in the answer, and the event holds the cleared field)', async () => {
    const c = await create(FULL)
    const r = await patch(c['id'], { website: null, email: null, phone: null, tax_id: null, external_id: null })
    expect(r.status, JSON.stringify(r.json)).toBe(200)
    expect(r.json['customer']).toMatchObject({ website: null, email: null, phone: null, tax_id: null, external_id: null, name: 'Acme', currency: 'EUR' })
    expect(r.json['skipped_fields']).toEqual([])
    const last = (await stream(c['id'])).at(-1)!
    expect(last.type).toBe('CustomerUpdated')
    expect(last.payload).toMatchObject({ website: '', email: '', phone: '', tax_id: '', external_id: '', name: 'Acme' })
    expect(JSON.stringify(last.payload)).not.toMatch(/[a-z]+[A-Z][a-z]+"?:/) // snake_case payload
    const list = (await call('GET', '/api/customers', PERSON())).json['customers'] as Array<Record<string, any>>
    expect(list.find((x) => x['id'] === c['id'])).toMatchObject({ email: null, external_id: null })
  })

  it('/changes shows the update', async () => {
    const c = await create(FULL)
    await patch(c['id'], { phone: null })
    const ch = (await call('GET', '/api/changes', PERSON())).json['changes'] as Array<Record<string, any>>
    expect(ch.filter((x) => x['id'] === c['id']).map((x) => x['type'])).toEqual(['CustomerCreated', 'CustomerUpdated'])
  })

  it('name, kind and currency cannot be cleared: 400, nothing written', async () => {
    const c = await create(FULL)
    const n = (await stream(c['id'])).length
    for (const body of [{ name: null }, { kind: null }, { roles: null }, { currency: null }]) expect((await patch(c['id'], body)).status, JSON.stringify(body)).toBe(400)
    expect((await stream(c['id'])).length).toBe(n)
  })

  it('an address is merged part by part: a part set, a part null clears it, the rest stays; null clears all of it', async () => {
    const c = await create(FULL)
    const r = await patch(c['id'], { address: { city: null, line2: 'Floor 3', country: null } })
    expect(r.json['customer']['address']).toEqual({ line1: '1 Main', line2: 'Floor 3', state: 'IDF', postal_code: '75001' })
    const r2 = await patch(c['id'], { address: { line1: 'New street' } })
    expect(r2.json['customer']['address']).toEqual({ line1: 'New street', line2: 'Floor 3', state: 'IDF', postal_code: '75001' })
    const r3 = await patch(c['id'], { address: null })
    expect(r3.json['customer']['address']).toBeNull()
    const r4 = await patch(c['id'], { address: { city: 'Lyon' } })
    expect(r4.json['customer']['address']).toEqual({ city: 'Lyon' })
  })

  it('clearing something already empty changes nothing and writes no event', async () => {
    const c = await create({ name: 'Bare' })
    const n = (await stream(c['id'])).length
    const r = await patch(c['id'], { email: null, external_id: null })
    expect(r.status).toBe(200)
    expect((await stream(c['id'])).length).toBe(n)
  })

  it('locks apply to a clear exactly as to a set: skipped for an agent, skipped for a person too unless the same request unlocks', async () => {
    const c = await create(FULL)
    await patch(c['id'], { lock: ['email', 'website', 'address'] })
    const agent = NON_PERSONS[0]![1]()
    const asAgent = await patch(c['id'], { email: null, website: null, address: null, phone: null }, agent)
    expect(asAgent.status).toBe(200)
    expect(asAgent.json['skipped_fields']).toEqual(['email', 'website', 'address'])
    expect(asAgent.json['customer']).toMatchObject({ email: 'a@acme.test', website: 'acme.com', phone: null })
    expect(asAgent.json['customer']['address']).toMatchObject({ line1: '1 Main' })
    // the same as a set today: a person's plain write to a locked field is skipped too
    const plain = await patch(c['id'], { email: null })
    expect(plain.json['skipped_fields']).toEqual(['email'])
    expect((await get(c['id']))['email']).toBe('a@acme.test')
    // a person may unlock and clear in one request
    const both = await patch(c['id'], { unlock: ['email'], email: null })
    expect(both.json['skipped_fields']).toEqual([])
    expect(both.json['customer']['email']).toBeNull()
  })

  it('clearing external_id frees it for another record; so does changing it, and so does archiving', async () => {
    const a = await create({ name: 'A', external_id: 'x' })
    expect((await call('POST', '/api/customers', PERSON(), { name: 'B', external_id: 'x' })).status).toBe(409)
    await patch(a['id'], { external_id: null })
    const b = await create({ name: 'B', external_id: 'x' })
    expect((await call('GET', '/api/customers?external_id=x', PERSON())).json['customer']['id']).toBe(b['id'])
    await patch(b['id'], { external_id: 'y' })
    const c = await create({ name: 'C', external_id: 'x' })
    expect(c['external_id']).toBe('x')
    expect((await call('DELETE', `/api/customers/${c['id']}`, PERSON())).status).toBe(204)
    expect((await create({ name: 'D', external_id: 'x' }))['external_id']).toBe('x')
  })

  it('archive and restore keep a cleared field cleared, and an old-shaped (camelCase) event before a clear still folds', async () => {
    const c = await create(FULL)
    await patch(c['id'], { email: null, external_id: null })
    expect((await call('DELETE', `/api/customers/${c['id']}`, PERSON())).status).toBe(204)
    const restored = await call('POST', `/api/customers/${c['id']}/restore`, PERSON())
    expect(restored.status).toBe(200)
    expect(restored.json['customer']).toMatchObject({ email: null, external_id: null, phone: '1' })
    // an old-shaped stream (camelCase), then a clear, then archive and restore
    const oldId = 'cust_old_shape_1'
    await raw().append(oldId, 0, [{ type: 'CustomerCreated', streamId: oldId, actor: 'test', payload: { externalId: 'old-ext', name: 'Old', email: 'o@o.test', phone: '', taxId: 'T', currency: '', address: '{}', metadata: '{}', kind: 'company', roles: ',customer,', website: '', locked: '[]', shortId: 'OLD1', at: Date.now() } }], { streamType: 'customer' })
    expect(await get(oldId)).toMatchObject({ external_id: 'old-ext', tax_id: 'T' })
    const r = await patch(oldId, { external_id: null, tax_id: null })
    expect(r.json['customer']).toMatchObject({ external_id: null, tax_id: null, email: 'o@o.test' })
    await call('DELETE', `/api/customers/${oldId}`, PERSON())
    expect((await call('POST', `/api/customers/${oldId}/restore`, PERSON())).json['customer']).toMatchObject({ external_id: null, tax_id: null, email: 'o@o.test' })
  })
})

// ── C. an external id is claimed, so a race has one winner ───────────────────

describe('two writes racing for one external id', () => {
  it('six simultaneous creates: exactly one wins, the others are told it is taken (or to retry), one record exists', async () => {
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => call('POST', '/api/customers', PERSON(), { name: `R${i}`, external_id: 'race-1' })))
    const won = results.filter((r) => r.status === 201)
    expect(won).toHaveLength(1)
    for (const r of results.filter((x) => x.status !== 201)) {
      expect(r.status).toBe(409)
      expect(['external_id_taken', 'conflict']).toContain(r.json['error'])
    }
    const rows = (await raw().query<{ id: string }>('customers', { where: { external_id: { eq: 'race-1' } } })).rows
    expect(rows).toHaveLength(1)
    expect(rows[0]!.id).toBe(won[0]!.json['customer']['id'])
  })

  it('a create racing an update that sets the same id: one wins', async () => {
    const a = await create({ name: 'A' })
    const [u, c] = await Promise.all([
      patch(a['id'], { external_id: 'race-2' }),
      call('POST', '/api/customers', PERSON(), { name: 'B', external_id: 'race-2' }),
    ])
    expect([u.status, c.status].filter((s) => s === 200 || s === 201)).toHaveLength(1)
    expect((await raw().query('customers', { where: { external_id: { eq: 'race-2' } } })).rows).toHaveLength(1)
  })

  it('a claim nobody holds (the writer died) blocks for a short while, then is taken over', async () => {
    const claimsFor = (ext: string) => `ext_${createHash('sha256').update(ext).digest('hex').slice(0, 40)}`
    const claim = (ext: string, at: number) => raw().append(claimsFor(ext), 0, [{ type: 'ExternalIdClaimed', streamId: claimsFor(ext), actor: 'test', payload: { external_id: ext, customer_id: 'cust_ghost', at } }], { streamType: 'external_id' })
    await claim('orphan-fresh', Date.now())
    const fresh = await call('POST', '/api/customers', PERSON(), { name: 'Blocked', external_id: 'orphan-fresh' })
    expect(fresh.status).toBe(409)
    expect(fresh.json['error']).toBe('conflict')

    await claim('orphan-old', Date.now() - 120_000)
    expect((await create({ name: 'Takes over', external_id: 'orphan-old' }))['external_id']).toBe('orphan-old')
  })
})
