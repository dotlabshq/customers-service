/**
 * Workspace ADR 0013 D6 (customers-service, stage 1): a service calling as
 * itself may do an action only where `CUSTOMERS_ACTIONS[action].services` names
 * it, decided here from the constant, with no question to org-service. A call
 * the list does not name is allowed and logged (`service_call_not_listed`);
 * `ENFORCE_SERVICE_ACTIONS=1` refuses it.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { bootTestFoldBase, fakeOrgService, makeServiceToken, makeTestApp, makeToken, newOrgId, type TestFoldBase } from './setup.js'
import { CUSTOMERS_ACTIONS } from '../lib/org.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
let fb: TestFoldBase
let app: App
let orgId: string
let restore: ReturnType<typeof fakeOrgService>
let warn: MockInstance
const saved = { enforce: process.env['ENFORCE_SERVICE_ACTIONS'], callers: process.env['SERVICE_CALLERS'] }

const as = (sub: string) => ({ token: makeServiceToken(sub) })
const notListed = () => warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('service_call_not_listed')).map((l) => JSON.parse(l) as Record<string, unknown>)
const count = async () => ((await (await app.get('/api/customers', { token: makeToken() })).json()) as { customers: unknown[] }).customers.length
const made = async (o: { token?: string } = {}) => ((await (await app.post('/api/customers', { name: 'Acme', external_id: `ext-${Math.random()}` }, o)).json()) as { customer: { id: string } }).customer.id

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => {
  delete process.env['ENFORCE_SERVICE_ACTIONS']; delete process.env['SERVICE_CALLERS']
  orgId = newOrgId(); app = await makeTestApp(fb, orgId)
  restore = fakeOrgService({ [orgId]: 'owner' })
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  restore(); warn.mockRestore()
  for (const [k, v] of [['ENFORCE_SERVICE_ACTIONS', saved.enforce], ['SERVICE_CALLERS', saved.callers]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v
  }
})

describe('the manifest names who may call each action as themselves', () => {
  it('stripe and `product` (the realm\'s product backend, never a product\'s name) read and write; nobody archives', () => {
    expect(Object.fromEntries(Object.entries(CUSTOMERS_ACTIONS).map(([a, s]) => [a, (s as { services?: readonly string[] }).services]))).toEqual({
      'customer.read': ['stripe', 'product'],
      'customer.write': ['stripe', 'product'],
      'customer.archive': undefined,
    })
  })
})

describe('stage 1 (no ENFORCE_SERVICE_ACTIONS): allowed, and a call not listed is logged', () => {
  it('a listed caller is not logged; org-service is not asked about any service', async () => {
    process.env['SERVICE_CALLERS'] = 'product:driptab'
    const id = await made(as('stripe'))
    expect((await app.get(`/api/customers/${id}`, as('stripe-service'))).status).toBe(200)
    expect((await app.get(`/api/customers?external_id=nope`, as('driptab'))).status).toBe(404)
    expect((await app.patch(`/api/customers/${id}`, { metadata: { orders: [] } }, as('driptab'))).status).toBe(200)
    expect(notListed()).toEqual([])
    expect(restore.calls.permissions).toBe(0)
  })

  it('a caller the manifest does not name is still allowed, with one structured line naming it', async () => {
    const res = await app.post('/api/customers', { name: 'Billing made' }, as('billing'))
    expect(res.status).toBe(201)
    expect(notListed()).toEqual([{ level: 'warn', event: 'service_call_not_listed', service: 'customers', caller: 'billing', action: 'customer.write', route: 'POST /api/customers', org_id: orgId, enforced: false }])
    // stripe and a product may read and write, not archive
    process.env['SERVICE_CALLERS'] = 'product:driptab'
    const id = ((await res.json()) as { customer: { id: string } }).customer.id
    expect((await app.del(`/api/customers/${id}`, as('stripe'))).status).toBe(204)
    expect((await app.post(`/api/customers/${id}/restore`, {}, as('driptab'))).status).toBe(200)
    expect(notListed().slice(1).map((l) => [l['caller'], l['action']])).toEqual([['stripe', 'customer.archive'], ['driptab', 'customer.archive']])
    expect(restore.calls.permissions).toBe(0)
  })

  it('a product the realm has not mapped to `product` is logged even for a read (and still allowed)', async () => {
    expect((await app.get('/api/customers', as('driptab'))).status).toBe(200)
    expect(notListed()).toEqual([expect.objectContaining({ caller: 'driptab', action: 'customer.read', enforced: false })])
  })

  it('people are untouched: asked of org-service as before, never logged', async () => {
    expect((await app.get('/api/customers', { token: makeToken('u-1') })).status).toBe(200)
    expect(restore.calls.permissions).toBe(1)
    expect(notListed()).toEqual([])
  })
})

describe('ENFORCE_SERVICE_ACTIONS=1: a call not listed is 403 service_not_allowed, and nothing is written', () => {
  beforeEach(() => { process.env['ENFORCE_SERVICE_ACTIONS'] = '1' })

  it('stripe and a mapped product read and write; neither archives nor restores; billing is refused a read and a write', async () => {
    process.env['SERVICE_CALLERS'] = 'product:driptab'
    const id = await made(as('stripe'))
    expect((await app.get(`/api/customers/${id}`, as('driptab'))).status).toBe(200)
    expect((await app.patch(`/api/customers/${id}`, { email: 'a@acme.test' }, as('driptab'))).status).toBe(200)
    const refused = await app.del(`/api/customers/${id}`, as('stripe'))
    expect(refused.status).toBe(403)
    expect(await refused.json()).toEqual({ error: 'forbidden', reason: 'service_not_allowed', permission: 'customer.archive', message: 'This service may not call customer.archive as itself' })
    expect((await app.del(`/api/customers/${id}`, as('driptab'))).status).toBe(403)
    expect((await app.post(`/api/customers/${id}/restore`, {}, as('stripe'))).status).toBe(403)
    expect((await app.get('/api/customers', as('billing'))).status).toBe(403)
    expect((await app.post('/api/customers', { name: 'Not written' }, as('billing'))).status).toBe(403)
    // nothing was archived and nothing more was written: the one customer stripe made is there
    expect(await count()).toBe(1)
    expect(notListed().map((l) => [l['caller'], l['action'], l['enforced']])).toEqual([
      ['stripe', 'customer.archive', true], ['driptab', 'customer.archive', true], ['stripe', 'customer.archive', true],
      ['billing', 'customer.read', true], ['billing', 'customer.write', true],
    ])
    // the one question org-service got was the owner's read in count(); never one about a service
    expect(restore.calls.permissions).toBe(1)
  })

  it('`product` matches only what the realm maps to it: not driptab unmapped, not a client called product or product-service', async () => {
    for (const sub of ['driptab', 'product', 'product-service']) expect((await app.get('/api/customers', as(sub))).status, sub).toBe(403)
    process.env['SERVICE_CALLERS'] = 'product:driptab,product:tallyroll-api'
    for (const sub of ['driptab', 'tallyroll-api']) expect((await app.get('/api/customers', as(sub))).status, sub).toBe(200)
    for (const sub of ['product', 'product-service', 'quillpath-api']) expect((await app.get('/api/customers', as(sub))).status, sub).toBe(403)
  })

  it('a realm whose stripe client has another id names it in SERVICE_CALLERS; `<name>-service` needs no entry', async () => {
    expect((await app.post('/api/customers', { name: 'Acme' }, as('stripe-prod'))).status).toBe(403)
    process.env['SERVICE_CALLERS'] = 'stripe:stripe-prod'
    expect((await app.post('/api/customers', { name: 'Acme' }, as('stripe-prod'))).status).toBe(201)
    expect((await app.get('/api/customers', as('stripe-service'))).status).toBe(200)
    expect((await app.get('/api/customers', as('stripe-prod-service'))).status).toBe(403)
  })

  it('rules about data stay: a listed service may not lock a field, only a person does', async () => {
    const id = await made(as('stripe'))
    const res = await app.patch(`/api/customers/${id}`, { lock: ['name'] }, as('stripe'))
    expect(res.status).toBe(403)
    expect(((await res.json()) as { error: string }).error).toBe('person_only')
    expect((await app.patch(`/api/customers/${id}`, { lock: ['name'] }, { token: makeToken('u-1') })).status).toBe(200)
  })
})
