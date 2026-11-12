/**
 * customers-service 0.7: payload fields are snake_case (`external_id`, not
 * `externalId`). History is not rewritten, so the log holds both spellings;
 * foldbase reads a snake_case path from a camelCase payload when the snake_case
 * key is absent, and `restoreCustomer`, which merges raw payloads itself,
 * reads both. For every event type: an old-shaped event appended raw and a new
 * one written through the store fold into the same row; restore works across
 * both; `/changes` is unchanged.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { FoldBase } from '@baseworks/foldbase'
import { bootTestFoldBase, fakeOrgService, makeTestApp, newOrgId, type TestFoldBase } from './setup.js'
import { snake } from '../store.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
let fb: TestFoldBase
let app: App
let orgId: string
let restoreOrg: () => void

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => {
  orgId = newOrgId()
  app = await makeTestApp(fb, orgId)
  restoreOrg = fakeOrgService({ [orgId]: 'owner' })
})
afterEach(() => restoreOrg())

const json = async <T = Record<string, any>>(res: Response) => (await res.json()) as T
const raw = () => new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: orgId }).withAuth({ uid: 'customers-service', role: 'admin' })
let n = 0
const uid = (p: string) => `${p}-${++n}-${Math.random().toString(36).slice(2, 8)}`
const append = (stream: string, version: number, type: string, payload: Record<string, unknown>, streamType = 'customer') =>
  raw().append(stream, version, [{ type, streamId: stream, actor: 'test', payload }], { streamType })

/** A record as an older release wrote its snapshot: camelCase. */
const OLD = (o: Record<string, unknown> = {}) => ({
  externalId: '', name: 'Acme', email: '', phone: '', taxId: '', currency: '', address: '{}', metadata: '{}',
  kind: 'company', roles: ',customer,', website: '', locked: '[]', ...o,
})
/** A record as 0.7 writes it. */
const NEW = (o: Record<string, unknown> = {}) => ({
  external_id: '', name: 'Acme', email: '', phone: '', tax_id: '', currency: '', address: '{}', metadata: '{}',
  kind: 'company', roles: ',customer,', website: '', locked: '[]', ...o,
})
const view = ({ id: _i, short_id: _s, created_at: _c, updated_at: _u, ...c }: Record<string, any>) => c
const get = async (id: string) => (await json<{ customer: Record<string, any> }>(await app.get(`/customers/${id}`))).customer

describe('every event type folds the same in either spelling', () => {
  it('CustomerCreated: external_id, tax_id, short_id', async () => {
    const a = uid('c'), b = uid('c')
    await append(a, 0, 'CustomerCreated', { ...OLD({ externalId: 'x-1', taxId: 'TR123', email: 'a@acme.test', currency: 'EUR' }), shortId: 'sh0001', at: 5 })
    await append(b, 0, 'CustomerCreated', { ...NEW({ external_id: 'x-1', tax_id: 'TR123', email: 'a@acme.test', currency: 'EUR' }), short_id: 'sh0002', at: 5 })
    const ra = await get(a), rb = await get(b)
    expect(view(ra)).toEqual(view(rb))
    expect(ra).toMatchObject({ short_id: 'sh0001', external_id: 'x-1', tax_id: 'TR123', created_at: 5 })
    expect(rb['short_id']).toBe('sh0002')
    // and through the store
    const made = await json<{ customer: Record<string, any> }>(await app.post('/customers', { name: 'Acme', external_id: 'x-3', tax_id: 'TR123', email: 'a@acme.test', currency: 'EUR' }))
    expect(view(made.customer)).toEqual({ ...view(rb), external_id: 'x-3' })
  })

  it('CustomerUpdated: an old-shaped update then a new one, on one stream', async () => {
    const id = uid('c')
    await append(id, 0, 'CustomerCreated', { ...OLD(), shortId: 'sh1', at: 1 })
    await append(id, 1, 'CustomerUpdated', { ...OLD({ name: 'Acme 2', externalId: 'x-9', taxId: 'T9' }), at: 2 })
    expect(await get(id)).toMatchObject({ name: 'Acme 2', external_id: 'x-9', tax_id: 'T9' })
    const res = await app.patch(`/customers/${id}`, { name: 'Acme 3', tax_id: 'T10' })
    expect(res.status).toBe(200)
    expect(await get(id)).toMatchObject({ name: 'Acme 3', external_id: 'x-9', tax_id: 'T10' })
    await append(id, 3, 'CustomerUpdated', { ...OLD({ name: 'Acme 4', externalId: 'x-9', taxId: 'T10' }), at: 4 })
    expect(await get(id)).toMatchObject({ name: 'Acme 4' })
  })

  it('CustomerArchived and CustomerRestored: old shape in, row back', async () => {
    const a = uid('c'), b = uid('c')
    for (const [id, shape] of [[a, 'old'], [b, 'new']] as const) {
      await append(id, 0, 'CustomerCreated', { ...(shape === 'old' ? OLD({ externalId: `x-${id}`, taxId: 'T1' }) : NEW({ external_id: `x-${id}`, tax_id: 'T1' })), [shape === 'old' ? 'shortId' : 'short_id']: `s-${id.slice(-5)}`, at: 3 })
      await append(id, 1, 'CustomerArchived', {})
      expect((await app.get(`/customers/${id}`)).status).toBe(404)
      const back = await append(id, 2, 'CustomerRestored', shape === 'old'
        ? { ...OLD({ externalId: `x-${id}`, taxId: 'T1' }), shortId: `s-${id.slice(-5)}`, createdAt: 3, at: 9 }
        : { ...NEW({ external_id: `x-${id}`, tax_id: 'T1' }), short_id: `s-${id.slice(-5)}`, created_at: 3, at: 9 })
      void back
    }
    const ra = await get(a), rb = await get(b)
    expect(ra).toMatchObject({ external_id: `x-${a}`, tax_id: 'T1', created_at: 3 })
    expect(rb).toMatchObject({ external_id: `x-${b}`, tax_id: 'T1', created_at: 3 })
    expect(Object.keys(view(ra))).toEqual(Object.keys(view(rb)))
  })

  it('LinkCreated, LinkRetitled, LinkRemoved: person_id / personId', async () => {
    const person = uid('p'), company = uid('co')
    await append(person, 0, 'CustomerCreated', { ...OLD({ name: 'Pat', kind: 'person' }), shortId: 'shp', at: 1 })
    await append(company, 0, 'CustomerCreated', { ...NEW({ name: 'Co' }), short_id: 'shc', at: 1 })
    const a = uid('l'), b = uid('l')
    await append(a, 0, 'LinkCreated', { personId: person, companyId: company, title: 'CFO', at: 2 }, 'customer_link')
    const links = async () => (await json<{ links: Array<{ id: string; title: string | null; person: { id: string }; company: { id: string } }> }>(await app.get(`/customers/${person}/links`))).links
    expect(await links()).toEqual([expect.objectContaining({ id: a, title: 'CFO', person: expect.objectContaining({ id: person }), company: expect.objectContaining({ id: company }) })])
    await append(a, 1, 'LinkRetitled', { title: 'CEO', at: 3 }, 'customer_link')
    expect((await links())[0]!.title).toBe('CEO')
    await append(a, 2, 'LinkRemoved', {}, 'customer_link')
    expect(await links()).toEqual([])
    await append(b, 0, 'LinkCreated', { person_id: person, company_id: company, title: '', at: 4 }, 'customer_link')
    expect((await links())[0]).toMatchObject({ id: b, title: null })
  })
})

describe('restore across old and new events', () => {
  it('created old-shaped, changed through the store, archived, restored: the store\'s change is what comes back', async () => {
    const id = uid('c')
    await append(id, 0, 'CustomerCreated', { ...OLD({ externalId: 'x-r1', taxId: 'T1', email: 'old@acme.test' }), shortId: 'shr001', at: 11 })
    expect((await app.patch(`/customers/${id}`, { name: 'Renamed', phone: '555' })).status).toBe(200)
    expect((await app.del(`/customers/${id}`)).status).toBe(204)
    const res = await app.post(`/customers/${id}/restore`, {})
    expect(res.status).toBe(200)
    expect((await json<{ customer: Record<string, any> }>(res)).customer).toMatchObject({
      id, short_id: 'shr001', created_at: 11, external_id: 'x-r1', tax_id: 'T1', email: 'old@acme.test', name: 'Renamed', phone: '555',
    })
    // what restore wrote is snake_case
    const last = (await raw().readStream(id)).at(-1)!
    expect(last.type).toBe('CustomerRestored')
    expect(Object.keys(last.payload).filter((k) => /[A-Z]/.test(k))).toEqual([])
    expect(last.payload).toMatchObject({ external_id: 'x-r1', tax_id: 'T1', short_id: 'shr001', created_at: 11 })
  })

  it('created by the store, updated old-shaped by an older instance, archived, restored: the later, old-shaped, update wins', async () => {
    const made = await json<{ customer: Record<string, any> }>(await app.post('/customers', { name: 'Fresh', external_id: 'x-r2', tax_id: 'T2' }))
    const id = made.customer['id'] as string
    const v = (await raw().streamVersion(id)).version
    await append(id, v, 'CustomerUpdated', { ...OLD({ name: 'Older Instance', externalId: 'x-r3', taxId: 'T3' }), at: Date.now() })
    expect((await app.del(`/customers/${id}`)).status).toBe(204)
    const res = await app.post(`/customers/${id}/restore`, {})
    expect(res.status).toBe(200)
    expect((await json<{ customer: Record<string, any> }>(res)).customer).toMatchObject({ name: 'Older Instance', external_id: 'x-r3', tax_id: 'T3', short_id: made.customer['short_id'] })
  })

  it('a record from before 0.4.0 (no kind, roles, website, locked) restores as a customer company', async () => {
    const id = uid('c')
    await append(id, 0, 'CustomerCreated', { externalId: '', name: 'Ancient', email: '', phone: '', taxId: '', currency: '', address: '{}', metadata: '{}', shortId: 'sha001', at: 1 })
    await append(id, 1, 'CustomerArchived', {})
    const res = await app.post(`/customers/${id}/restore`, {})
    expect(res.status).toBe(200)
    expect((await json<{ customer: Record<string, any> }>(res)).customer).toMatchObject({ name: 'Ancient', kind: 'company', roles: ['customer'], short_id: 'sha001', created_at: 1 })
  })

  it('the external id an old-shaped record held is still taken: restore of another is a conflict', async () => {
    const a = uid('c'), b = uid('c')
    await append(a, 0, 'CustomerCreated', { ...OLD({ externalId: 'x-dup' }), shortId: 'sd1', at: 1 })
    await append(a, 1, 'CustomerArchived', {})
    await append(b, 0, 'CustomerCreated', { ...OLD({ externalId: 'x-dup', name: 'Other' }), shortId: 'sd2', at: 2 })
    const res = await app.post(`/customers/${a}/restore`, {})
    expect(res.status).toBe(409)
    expect((await json<{ error: string }>(res)).error).toBe('external_id_taken')
  })

  it('snake(): camelCase keys become snake_case, snake_case keys stay, both present: the snake_case one', () => {
    expect(snake({ externalId: 'a', taxId: 'b', shortId: 'c', createdAt: 1, at: 2, name: 'n' })).toEqual({ external_id: 'a', tax_id: 'b', short_id: 'c', created_at: 1, at: 2, name: 'n' })
    expect(snake({ external_id: 'a', short_id: 'c' })).toEqual({ external_id: 'a', short_id: 'c' })
    expect(snake({ externalId: 'old', external_id: 'new' })).toEqual({ external_id: 'new' })
    expect(snake({})).toEqual({})
  })
})

describe('/changes is unchanged in shape and order across both spellings', () => {
  it('old-shaped and new events, in order; the cursor continues; entity filters still work', async () => {
    const a = uid('c')
    await append(a, 0, 'CustomerCreated', { ...OLD({ name: 'One' }), shortId: 'ch1', at: 1 })
    const made = await json<{ customer: Record<string, any> }>(await app.post('/customers', { name: 'Two' }))
    await append(uid('l'), 0, 'LinkCreated', { personId: 'p', companyId: 'c', title: '', at: 3 }, 'customer_link')
    const feed = await json<{ changes: Array<{ seq: number; type: string; id: string; actor: string; at: number }>; cursor: string }>(await app.get('/changes'))
    // The default feed is the records'; the links have their own (`entity=link`).
    expect(feed.changes.map((c) => [c.type, c.id])).toEqual([['CustomerCreated', a], ['CustomerCreated', made.customer['id']]])
    expect(feed.changes.map((c) => c.actor)).toEqual(['test', expect.stringMatching(/^user:/)])
    expect(Object.keys(feed.changes[0]!).sort()).toEqual(['actor', 'at', 'id', 'seq', 'type'])
    const rest = await json<{ changes: unknown[]; cursor: string }>(await app.get(`/changes?after=${feed.changes[0]!.seq}`))
    expect(rest.changes).toHaveLength(1)
    expect((await json<{ changes: unknown[] }>(await app.get('/changes?entity=link'))).changes).toHaveLength(1)
  })
})

// ── nothing in src still speaks the old names ────────────────────────────────
// Not read: the GraphQL schema (camelCase is that contract's own), and cli.ts, where `opts.externalId` is the
// name commander gives to `--external-id`.

const here = dirname(fileURLToPath(import.meta.url))
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f)
    return statSync(p).isDirectory() ? (f === '__tests__' ? [] : walk(p)) : p.endsWith('.ts') ? [p] : []
  })

describe('the source is snake_case', () => {
  const OLDNAMES = /\.(userId|orgId|orgRole|scopeId|tokenType|requestId|realmToken)\b|get\('(orgId|orgRole|scopeId|requestId|realmToken)'\)|\.(externalId|taxId|shortId|createdAt|personId|companyId)\b/
  const files = [...walk(resolve(here, '..')), ...walk(resolve(here, '../../clients/ts/src')).filter((f) => !f.includes('__tests__') && !f.endsWith('graphql.ts') && !f.endsWith('cli.ts'))]
  it.each(files.map((f) => [f.slice(resolve(here, '../..').length + 1), f] as const))('%s', (_n, f) => {
    const hits = readFileSync(f, 'utf8').split('\n').map((l, i) => [i + 1, l] as const).filter(([, l]) => OLDNAMES.test(l) && !/deprecated/.test(l))
    expect(hits).toEqual([])
  })
})
