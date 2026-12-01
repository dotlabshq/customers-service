/** The customers tools: names, access, permissions, inputs, what they call, what a model is told. */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { describe, expect, it } from 'vitest'
import { composeTools, runStdio } from '@baseworks/mcp'
import { CustomersError } from '../client.js'
import { customersTools } from '../mcp.js'

const calls: Array<[string, ...unknown[]]> = []
const fake = {
  page: async (o: unknown) => { calls.push(['page', o]); return { customers: [{ id: 'c1', name: 'Acme' }], next_cursor: 'cur1' } },
  getByExternalId: async (id: string) => { calls.push(['getByExternalId', id]); if (id === 'missing') throw new CustomersError(404, 'not_found', 'nope'); return { id: 'c2', external_id: id } },
  get: async (ref: string) => { calls.push(['get', ref]); if (ref === 'gone') throw new CustomersError(404, 'not_found', 'Customer not found'); return { id: 'c3', name: ref } },
  create: async (a: unknown) => { calls.push(['create', a]); return { id: 'new', ...(a as object) } },
  updateWithResult: async (ref: string, a: unknown) => { calls.push(['update', ref, a]); return { customer: { id: ref }, skipped_fields: ['email'] } },
  changes: async (o: unknown) => { calls.push(['changes', o]); return { changes: [], cursor: '7' } },
}

async function session(over: Partial<Parameters<typeof runStdio>[0]> = {}) {
  const [a, b] = InMemoryTransport.createLinkedPair()
  await runStdio({ tools: composeTools(customersTools()), token: 'x.y.z', transport: a, clients: () => ({ customers: fake }), ...over } as never)
  const client = new Client({ name: 'c', version: '1' })
  await client.connect(b)
  calls.length = 0
  return client
}
const out = (r: { content?: unknown }) => JSON.parse(((r.content as Array<{ text: string }>)[0]!).text)

describe('the tool set', () => {
  it('is <service>_<verb>, composes with itself once, and says read or write with the permission the service registered', () => {
    const tools = customersTools()
    expect(tools.map((t) => [t.name, t.access, t.permission])).toEqual([
      ['customers_list', 'read', 'customer.read'], ['customers_get', 'read', 'customer.read'],
      ['customers_create', 'write', 'customer.write'], ['customers_update', 'write', 'customer.write'], ['customers_changes', 'read', 'customer.read'],
    ])
    expect(composeTools(tools)).toHaveLength(5)
    expect(() => composeTools(tools, customersTools())).toThrow(/duplicate/)
  })
  it('permission names are the ones customers-service registers', async () => {
    const { CUSTOMERS_ACTIONS } = await import('../../../../src/lib/org.js')
    for (const t of customersTools()) expect(Object.keys(CUSTOMERS_ACTIONS)).toContain(t.permission)
  })
  it('descriptions are written for a model: when to use it, what it returns, and what needs a person', () => {
    const d = Object.fromEntries(customersTools().map((t) => [t.name, t.description]))
    expect(d['customers_list']).toMatch(/search before creating/i)
    expect(d['customers_list']).toMatch(/cursor: next/)
    expect(d['customers_get']).toMatch(/id, its short id, or its external id/)
    expect(d['customers_create']).toMatch(/WRITES/)
    expect(d['customers_create']).toMatch(/external_id_taken/)
    expect(d['customers_update']).toMatch(/skipped_fields/)
    expect(d['customers_update']).toMatch(/for a person/)
    expect(d['customers_changes']).toMatch(/cursor/)
    for (const t of customersTools()) expect(t.description.length, t.name).toBeGreaterThan(120)
  })
  it('does not offer locking, archiving or restoring', () => {
    const names = customersTools().map((t) => t.name).join(' ')
    expect(names).not.toMatch(/lock|archive|restore|delete/)
    expect(JSON.stringify(customersTools()[3]!.input.shape)).not.toMatch(/"lock"|"unlock"/)
  })
})

describe('through a real MCP client', () => {
  it('lists the five tools with their schemas and read-only hints', async () => {
    const t = (await (await session()).listTools()).tools
    expect(t.map((x) => x.name)).toEqual(['customers_list', 'customers_get', 'customers_create', 'customers_update', 'customers_changes'])
    expect(t.find((x) => x.name === 'customers_create')!.annotations).toMatchObject({ readOnlyHint: false })
    expect(t.find((x) => x.name === 'customers_list')!.annotations).toMatchObject({ readOnlyHint: true })
    expect((t.find((x) => x.name === 'customers_create')!.inputSchema as { required?: string[] }).required).toEqual(['name'])
  })

  it('list: a search, a page size, a cursor; the page comes back with its cursor', async () => {
    const c = await session()
    expect(out(await c.callTool({ name: 'customers_list', arguments: { q: 'acme', kind: 'company', role: 'supplier', limit: 5, cursor: 'c0', tax_id: 'T1' } }))).toEqual({ customers: [{ id: 'c1', name: 'Acme' }], next: 'cur1', next_cursor: 'cur1' })
    expect(calls).toEqual([['page', { limit: 5, q: 'acme', kind: 'company', role: 'supplier', tax_id: 'T1', cursor: 'c0' }]])
    calls.length = 0
    await c.callTool({ name: 'customers_list', arguments: {} })
    expect(calls).toEqual([['page', { limit: 100 }]])
  })
  it('list by external_id returns that record, or an empty list for a miss (not an error)', async () => {
    const c = await session()
    expect(out(await c.callTool({ name: 'customers_list', arguments: { external_id: 'ext-1' } }))).toEqual({ customers: [{ id: 'c2', external_id: 'ext-1' }], next: null, next_cursor: null })
    expect(out(await c.callTool({ name: 'customers_list', arguments: { external_id: 'missing' } }))).toEqual({ customers: [], next: null, next_cursor: null })
  })
  it('list refuses a page size out of range and an unknown kind', async () => {
    const c = await session()
    for (const args of [{ limit: 0 }, { limit: 501 }, { limit: 1.5 }, { kind: 'robot' }, { role: 'boss' }]) {
      const r = await c.callTool({ name: 'customers_list', arguments: args }).catch((e) => e)
      expect(r instanceof Error || (r as { isError?: boolean }).isError, JSON.stringify(args)).toBeTruthy()
    }
    expect(calls).toEqual([])
  })

  it('get: by any ref; a miss is a tool error carrying the service\'s code', async () => {
    const c = await session()
    expect(out(await c.callTool({ name: 'customers_get', arguments: { ref: 'abc' } }))).toEqual({ customer: { id: 'c3', name: 'abc' } })
    const r = await c.callTool({ name: 'customers_get', arguments: { ref: 'gone' } })
    expect(r.isError).toBe(true)
    expect(out(r)).toEqual({ error: 'not_found', status: 404, message: 'Customer not found' })
  })

  it('create: only what was given reaches the client; the record comes back', async () => {
    const c = await session()
    const r = out(await c.callTool({ name: 'customers_create', arguments: { name: 'Acme', kind: 'person', roles: ['supplier'], email: 'a@b.test', currency: 'EUR', address: { city: 'Berlin' }, metadata: { tier: 'gold' } } }))
    expect(r.customer).toMatchObject({ id: 'new', name: 'Acme', kind: 'person' })
    expect(calls).toEqual([['create', { name: 'Acme', kind: 'person', roles: ['supplier'], email: 'a@b.test', currency: 'EUR', address: { city: 'Berlin' }, metadata: { tier: 'gold' } }]])
  })
  it('create refuses what the API would: no name, a bad email, a bad currency, an unknown field', async () => {
    const c = await session()
    for (const args of [{}, { name: '' }, { name: 'x', email: 'nope' }, { name: 'x', currency: 'EURO' }, { name: 'x', roles: [] }]) {
      const r = await c.callTool({ name: 'customers_create', arguments: args }).catch((e) => e)
      expect(r instanceof Error || (r as { isError?: boolean }).isError, JSON.stringify(args)).toBeTruthy()
    }
    expect(calls).toEqual([])
    const r = await c.callTool({ name: 'customers_create', arguments: { name: 'x', lock: ['name'], secret: 1 } })
    expect(r.isError).toBe(true)
    expect((r.content as Array<{ text: string }>)[0]!.text).toMatch(/^unknown arguments 'lock', 'secret' for customers_create; known: /)
    expect(calls).toEqual([])
  })
  it('create with a duplicate external id is the service\'s error, not ours', async () => {
    const c = await session({ clients: () => ({ customers: { ...fake, create: async () => { throw new CustomersError(409, 'external_id_taken', "already exists") } } }) } as never)
    const r = await c.callTool({ name: 'customers_create', arguments: { name: 'x', external_id: 'e' } })
    expect(r.isError).toBe(true)
    expect(out(r)).toMatchObject({ error: 'external_id_taken', status: 409 })
  })

  it('update: the ref is split from the patch; the skipped fields come back; nothing to change is refused', async () => {
    const c = await session()
    expect(out(await c.callTool({ name: 'customers_update', arguments: { ref: 'c9', email: 'new@b.test', metadata: { a: 1 } } }))).toEqual({ customer: { id: 'c9' }, skipped_fields: ['email'] })
    expect(calls).toEqual([['update', 'c9', { email: 'new@b.test', metadata: { a: 1 } }]])
    calls.length = 0
    const none = await c.callTool({ name: 'customers_update', arguments: { ref: 'c9' } })
    expect(none.isError).toBe(true)
    expect(out(none).error).toBe('nothing_to_update')
    expect(calls).toEqual([])
  })
  it('update: null clears website, email, phone, tax_id, external_id and address parts; name and kind refuse null', async () => {
    const c = await session()
    const patch = { ref: 'c9', website: null, email: null, phone: null, tax_id: null, external_id: null, address: { city: null, line1: 'New' } }
    await c.callTool({ name: 'customers_update', arguments: patch })
    expect(calls).toEqual([['update', 'c9', { website: null, email: null, phone: null, tax_id: null, external_id: null, address: { city: null, line1: 'New' } }]])
    calls.length = 0
    await c.callTool({ name: 'customers_update', arguments: { ref: 'c9', address: null } })
    expect(calls).toEqual([['update', 'c9', { address: null }]])
    calls.length = 0
    for (const bad of [{ name: null }, { kind: null }]) {
      const r = await c.callTool({ name: 'customers_update', arguments: { ref: 'c9', ...bad } }).then((x) => x, (e) => ({ isError: true, e }))
      expect((r as { isError?: boolean }).isError).toBe(true)
    }
    expect(calls).toEqual([])
    expect(customersTools().find((t) => t.name === 'customers_update')!.description).toMatch(/null/)
  })
  it('update cannot lock or unlock: the fields are not in the schema and the call is refused', async () => {
    const c = await session()
    const r = await c.callTool({ name: 'customers_update', arguments: { ref: 'c9', name: 'N', lock: ['name'], unlock: ['email'] } })
    expect(r.isError).toBe(true)
    expect((r.content as Array<{ text: string }>)[0]!.text).toMatch(/^unknown arguments 'lock', 'unlock' for customers_update; known: /)
    expect(calls).toEqual([])
  })

  it('changes: the cursor in, the cursor out; entity selects the feed', async () => {
    const c = await session()
    expect(out(await c.callTool({ name: 'customers_changes', arguments: { after: '5', limit: 10, entity: 'link' } }))).toEqual({ changes: [], cursor: '7' })
    expect(calls).toEqual([['changes', { after: '5', limit: 10, entity: 'link' }]])
    calls.length = 0
    await c.callTool({ name: 'customers_changes', arguments: {} })
    expect(calls).toEqual([['changes', {}]])
  })

  it('a permission reader hides what the person may not do', async () => {
    const c = await session({ permissions: async () => ['customer.read'] })
    expect((await c.listTools()).tools.map((x) => x.name)).toEqual(['customers_list', 'customers_get', 'customers_changes'])
  })
})

const refused = async (c: Client, name: string, args: Record<string, unknown>) => {
  const r = await c.callTool({ name, arguments: args }).catch((e) => e)
  return r instanceof Error || !!(r as { isError?: boolean }).isError
}

describe('customers_list is paged by the service\'s cursor', () => {
  const rows = Array.from({ length: 7 }, (_, i) => ({ id: `c${i}` }))
  /** The service's keyset paging over `rows`: its cursors are its own, and it refuses one it did not give. */
  const paged = { ...fake, page: async (q: { limit: number; cursor?: string }) => {
    calls.push(['page', q])
    if (q.cursor && !/^after-\d+$/.test(q.cursor)) throw Object.assign(new Error('This cursor is not one this service gave'), { code: 'invalid_cursor', status: 400 })
    const from = q.cursor ? Number(q.cursor.slice(6)) : 0
    return { customers: rows.slice(from, from + q.limit), next_cursor: from + q.limit < rows.length ? `after-${from + q.limit}` : null }
  } }
  const open = () => session({ clients: () => ({ customers: paged }) } as never)
  const answer = (r: { content?: unknown }) => JSON.parse(((r.content as Array<{ text: string }>)[0]!).text)

  it('asks for 100 by default and says there is nothing more', async () => {
    const page = answer(await (await open()).callTool({ name: 'customers_list', arguments: {} }))
    expect(page.customers).toHaveLength(7)
    expect(page.next).toBeNull()
    expect(calls).toEqual([['page', { limit: 100 }]])
  })
  it('walks to the end with `next` as the cursor', async () => {
    const c = await open()
    const seen: string[] = []
    let cursor: string | null = null
    do {
      const page: { customers: Array<{ id: string }>; next: string | null } = answer(await c.callTool({ name: 'customers_list', arguments: { limit: 3, ...(cursor ? { cursor } : {}) } }))
      seen.push(...page.customers.map((r) => r.id))
      cursor = page.next
    } while (cursor)
    expect(seen).toEqual(rows.map((r) => r.id))
  })
  it('takes 500, refuses 501, and passes on the service\'s refusal of a cursor', async () => {
    const c = await open()
    await c.callTool({ name: 'customers_list', arguments: { limit: 500 } })
    expect(calls).toEqual([['page', { limit: 500 }]])
    expect(await refused(c, 'customers_list', { limit: 501 })).toBeTruthy()
    expect(answer(await c.callTool({ name: 'customers_list', arguments: { cursor: 'junk' } }))).toMatchObject({ error: 'invalid_cursor', status: 400 })
  })
  it('takes no `offset`: it never did', async () => {
    expect(await refused(await open(), 'customers_list', { offset: 5 })).toBeTruthy()
    expect(calls).toEqual([])
  })
  it('says how to page', () => {
    const d = customersTools().find((t) => t.name === 'customers_list')!.description
    for (const w of ['default 100', 'max 500', 'cursor: next']) expect(d, w).toContain(w)
  })
})
