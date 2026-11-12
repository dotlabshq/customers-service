/**
 * Reading at scale: several records by id, search, a cursor that walks a
 * directory without skipping or repeating, and the feed of what changed.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { FoldBase } from '@baseworks/foldbase'
import { bootTestFoldBase, fakeOrgService, makeTestApp, newOrgId, type TestFoldBase } from './setup.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
type Customer = { id: string; name: string }
type Page = { customers: Customer[]; next_cursor: string | null }
type Changes = { changes: { seq: number; type: string; id: string; actor: string; at: number }[]; cursor: string }

let fb: TestFoldBase
let app: App
let orgId: string
let restore: () => void

const json = async <T>(res: Response) => (await res.json()) as T
const make = async (body: Record<string, unknown>) =>
  (await json<{ customer: Customer }>(await app.post('/api/customers', body))).customer
const page = async (query: string) => json<Page>(await app.get(`/api/customers${query}`))

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => { orgId = newOrgId(); app = await makeTestApp(fb, orgId); restore = fakeOrgService({ [orgId]: 'owner' }) })
afterEach(() => restore())

describe('several records by id', () => {
  it('answers the ones that exist, in one request', async () => {
    const a = await make({ name: 'Acme' })
    const b = await make({ name: 'Beta' })
    await make({ name: 'Gamma' })
    const res = await page(`?ids=${a.id},${b.id},no-such-id,${a.id}`)
    expect(res.customers.map((c) => c.name).sort()).toEqual(['Acme', 'Beta'])
    expect((await page('?ids=')).customers).toEqual([])
  })

  it('refuses more than 100', async () => {
    const ids = Array.from({ length: 101 }, (_, i) => `id-${i}`).join(',')
    const res = await app.get(`/api/customers?ids=${ids}`)
    expect(res.status).toBe(400)
    expect(await json(res)).toMatchObject({ error: 'too_many_ids' })
  })

  it('never reaches into another organization', async () => {
    const a = await make({ name: 'Acme' })
    const other = newOrgId()
    restore(); restore = fakeOrgService({ [orgId]: 'owner', [other]: 'owner' })
    expect((await json<Page>(await app.get(`/api/customers?ids=${a.id}`, { org: other }))).customers).toEqual([])
  })
})

describe('search', () => {
  it('finds text in name, email, website, tax id and external id, with the other filters', async () => {
    await make({ name: 'Acme GmbH', email: 'billing@acme.test' })
    await make({ name: 'Beta', website: 'beta-acme.example' })
    await make({ name: 'Gamma', tax_id: '99ACME11' })
    await make({ name: 'Delta', external_id: 'crm-acme-7' })
    await make({ name: 'Ada Acme', kind: 'person' })
    await make({ name: 'Other' })
    const found = async (q: string) => (await page(q)).customers.map((c) => c.name).sort()
    expect(await found('?q=acme')).toEqual(['Acme GmbH', 'Ada Acme', 'Beta', 'Delta', 'Gamma'])
    expect(await found('?q=acme&kind=person')).toEqual(['Ada Acme'])
    expect(await found('?q=nothing-like-this')).toEqual([])
  })

  it('a wildcard is not a search for everything', async () => {
    await make({ name: 'Acme' })
    expect((await page('?q=zz%25')).customers).toEqual([])
    // Only wildcards is no search at all: the plain list.
    expect((await page('?q=%25')).customers).toHaveLength(1)
  })
})

describe('a cursor walks the whole directory', () => {
  type Row = Customer & { created_at: number }
  const walk = async (limit: number, extra = ''): Promise<Row[]> => {
    const seen: Row[] = []
    let cursor: string | null = null
    for (let pages = 0; pages < 200; pages++) {
      const p: { customers: Row[]; next_cursor: string | null } = await json(await app.get(`/api/customers?limit=${limit}${extra}${cursor ? `&cursor=${cursor}` : ''}`))
      expect(p.customers.length).toBeLessThanOrEqual(limit)
      seen.push(...p.customers)
      cursor = p.next_cursor
      if (!cursor) return seen
    }
    throw new Error('the walk did not end')
  }
  /** What the API promises: newest first by created_at, ties in one stable order (id, descending). */
  const inOrder = (rows: Row[]) => {
    for (let i = 1; i < rows.length; i++) {
      const a = rows[i - 1]!, b = rows[i]!
      expect(a.created_at > b.created_at || (a.created_at === b.created_at && a.id > b.id), `${a.id}@${a.created_at} before ${b.id}@${b.created_at}`).toBe(true)
    }
  }

  /** A customer as an older or a faster writer would leave it: the time is the caller's. */
  const appendAt = async (id: string, name: string, at: number) => {
    await new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: orgId }).append(id, 0, [{
      type: 'CustomerCreated', streamId: id, actor: 'u',
      payload: { externalId: '', name, email: '', phone: '', taxId: '', currency: '', address: '{}', metadata: '{}', shortId: `s${id.slice(-6)}`, at },
    }], { streamType: 'customer' })
  }

  it('page by page, each record once, newest first, and ends with null', async () => {
    const made: string[] = []
    for (let i = 0; i < 7; i++) made.push((await make({ name: `C${i}` })).id)
    const seen = await walk(3)
    expect(seen.map((c) => c.id).sort()).toEqual([...made].sort())
    expect(new Set(seen.map((c) => c.id)).size).toBe(7)
    inOrder(seen)
    expect((await page('?limit=3')).customers).toHaveLength(3)
  })

  it('records made in the same millisecond are neither skipped nor repeated, whatever the page size', async () => {
    const ids = Array.from({ length: 23 }, (_, i) => `same-ms-${String(i).padStart(2, '0')}-${Math.random().toString(36).slice(2, 8)}`)
    // 23 records at ONE instant, and 4 more at two other instants either side of it
    for (const id of ids) await appendAt(id, id, 1_700_000_000_000)
    const older = ['older-a', 'older-b'].map((n) => `${n}-${Math.random().toString(36).slice(2, 8)}`)
    const newer = ['newer-a', 'newer-b'].map((n) => `${n}-${Math.random().toString(36).slice(2, 8)}`)
    for (const id of older) await appendAt(id, id, 1_699_999_999_000)
    for (const id of newer) await appendAt(id, id, 1_700_000_001_000)
    const all = [...ids, ...older, ...newer]
    for (const limit of [1, 2, 3, 4, 5, 7, 10, 23, 26, 27, 28, 100]) {
      const seen = await walk(limit)
      expect(new Set(seen.map((c) => c.id)).size, `limit ${limit}: no repeats`).toBe(seen.length)
      expect(seen.map((c) => c.id).sort(), `limit ${limit}: nothing skipped`).toEqual([...all].sort())
      inOrder(seen)
      // the two instants either side bracket the tied ones
      expect(seen.slice(0, 2).map((c) => c.id).sort()).toEqual([...newer].sort())
      expect(seen.slice(-2).map((c) => c.id).sort()).toEqual([...older].sort())
    }
  })

  it('and with a filter that lets only some of the tied records through', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `tied-${String(i).padStart(2, '0')}-${Math.random().toString(36).slice(2, 8)}`)
    for (const [i, id] of ids.entries()) await appendAt(id, i % 2 ? `odd ${id}` : `even ${id}`, 1_700_000_000_000)
    const seen = await walk(2, '&q=odd')
    expect(seen.map((c) => c.id).sort()).toEqual(ids.filter((_, i) => i % 2).sort())
    inOrder(seen)
  })

  it('a record added mid-walk neither shifts nor repeats the ones already there', async () => {
    const original: string[] = []
    for (let i = 0; i < 4; i++) original.push((await make({ name: `C${i}` })).id)
    const first = await page('?limit=2')
    const late = await make({ name: 'Late' })
    const second = await page(`?limit=2&cursor=${first.next_cursor}`)
    const ids = [...first.customers, ...second.customers].map((c) => c.id)
    // every record that was there is seen exactly once; the late one may or may not be (it depends on where it sorts), and never twice
    expect(new Set(ids).size).toBe(ids.length)
    for (const id of original) expect(ids.filter((x) => x === id)).toHaveLength(1)
    expect(ids.filter((x) => x === late.id).length).toBeLessThanOrEqual(1)
  })

  it('a full last page still ends, and a cursor nobody gave is 400', async () => {
    await make({ name: 'A' }); await make({ name: 'B' })
    expect((await page('?limit=2')).next_cursor).toBeNull()
    const res = await app.get('/api/customers?cursor=not-a-cursor')
    expect(res.status).toBe(400)
    expect(await json(res)).toMatchObject({ error: 'invalid_cursor' })
  })

  it('offset still works for callers that use it', async () => {
    for (let i = 0; i < 3; i++) await make({ name: `C${i}` })
    expect((await page('?limit=1&offset=1')).customers.map((c) => c.name)).toEqual(['C1'])
  })
})

describe('the change feed', () => {
  it('says what happened, in order, and continues from its cursor', async () => {
    const a = await make({ name: 'Acme' })
    await app.patch(`/api/customers/${a.id}`, { name: 'Acme GmbH' })
    const first = await json<Changes>(await app.get('/api/changes'))
    expect(first.changes.map((c) => [c.type, c.id])).toEqual([['CustomerCreated', a.id], ['CustomerUpdated', a.id]])
    expect(first.changes[0]).toMatchObject({ actor: 'user:user-test-001' })
    expect(first.changes[1]!.seq).toBeGreaterThan(first.changes[0]!.seq)

    // Nothing new: no changes, and the cursor stays where it was.
    expect(await json<Changes>(await app.get(`/api/changes?after=${first.cursor}`))).toEqual({ changes: [], cursor: first.cursor })

    await app.del(`/api/customers/${a.id}`)
    await app.post(`/api/customers/${a.id}/restore`, {})
    const next = await json<Changes>(await app.get(`/api/changes?after=${first.cursor}`))
    expect(next.changes.map((c) => c.type)).toEqual(['CustomerArchived', 'CustomerRestored'])
  })

  it('pages with limit, and keeps links in a feed of their own', async () => {
    const acme = await make({ name: 'Acme' })
    const ada = await make({ name: 'Ada', kind: 'person' })
    const { link } = await json<{ link: { id: string } }>(await app.post(`/api/customers/${acme.id}/links`, { to: ada.id }))
    const one = await json<Changes>(await app.get('/api/changes?limit=1'))
    expect(one.changes).toHaveLength(1)
    const rest = await json<Changes>(await app.get(`/api/changes?after=${one.cursor}`))
    expect(rest.changes.map((c) => c.id)).toEqual([ada.id])
    const links = await json<Changes>(await app.get('/api/changes?entity=link'))
    expect(links.changes.map((c) => [c.type, c.id])).toEqual([['LinkCreated', link.id]])
  })

  it('is one organization\'s, needs customer.read, and refuses a bad cursor or entity', async () => {
    await make({ name: 'Acme' })
    const other = newOrgId()
    restore(); restore = fakeOrgService({ [orgId]: 'viewer', [other]: 'owner' })
    expect((await json<Changes>(await app.get('/api/changes', { org: other }))).changes).toEqual([])
    expect((await app.get('/api/changes')).status).toBe(200)
    expect((await app.get('/api/changes?after=abc')).status).toBe(400)
    expect((await app.get('/api/changes?entity=invoice')).status).toBe(400)
    restore(); restore = fakeOrgService({ [orgId]: 'owner' }, { registered: false })
    expect((await app.get('/api/changes')).status).toBe(403)
  })
})
