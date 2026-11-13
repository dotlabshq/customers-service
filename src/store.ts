import { type FoldBase, FoldBaseError } from '@baseworks/foldbase'
import type { EmitAudit } from '@baseworks/auth/principal'
import { createHash } from 'node:crypto'
import { CustomerEvents, ExternalIdEvents, LinkEvents, LOCKABLE_FIELDS } from '@baseworks/customers/events'
import type {
  Customer,
  CustomerRow,
  Address,
  CreateCustomerInput,
  UpdateCustomerInput,
  UpdateResult,
  ListCustomersOptions,
  CustomerPage,
  ChangesPage,
  CustomerKind,
  CustomerRole,
  LockableField,
  CustomerLink,
  LinkRow,
} from '@baseworks/customers'
import { generateShortId } from '@baseworks/core'

/**
 * The customers domain over foldbase. Unlike org-service (tenant = 'platform'),
 * customers are **genuinely per-org**, so every operation runs against
 * `fb.withTenant(orgId)` — real tenant isolation, not a column filter. Reads run
 * as the service's own `admin` identity; route handlers enforce end-user scoping
 * (the org membership check).
 */

/**
 * Who caused a write, and the request it belongs to: `auditOf(c, { org_id })`
 * from `@baseworks/auth/hono` in a route. Every store function that writes
 * takes one; none invents an actor (workspace ADR 0004 §6).
 */
export type Audit = EmitAudit

export class StoreError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code)
    this.name = 'StoreError'
  }
}

/** Map a foldbase optimistic-concurrency conflict (409) to a retryable StoreError. */
function onConflict(e: unknown): never {
  if (e instanceof FoldBaseError && e.status === 409) throw new StoreError(409, 'conflict', 'Customer changed concurrently — retry')
  throw e
}

function parseJson<T>(s: string | null | undefined, fallback: T): T {
  if (!s) return fallback
  try {
    return JSON.parse(s) as T
  } catch {
    return fallback
  }
}

const orNull = (s: string): string | null => (s === '' ? null : s)

// A list cursor is where the last row stood. Opaque to callers; not a secret.
const writeCursor = (at: number, id: string): string => Buffer.from(`${at}:${id}`).toString('base64url')
function readCursor(cursor: string): { at: number; id: string } {
  const raw = Buffer.from(cursor, 'base64url').toString()
  const i = raw.indexOf(':')
  const at = Number(raw.slice(0, i))
  if (i < 1 || !Number.isFinite(at) || !raw.slice(i + 1)) throw new StoreError(400, 'invalid_cursor', 'This cursor is not one this service gave')
  return { at, id: raw.slice(i + 1) }
}

// A set of roles is stored as `,customer,supplier,` so one role can be matched
// with `like '%,supplier,%'`. Rows from before 0.4.0 hold NULL: a customer.
const encodeRoles = (roles: readonly string[]): string => `,${[...new Set(roles)].sort().join(',')},`
const decodeRoles = (s: string | null | undefined): CustomerRole[] => {
  const roles = (s ?? '').split(',').filter(Boolean) as CustomerRole[]
  return roles.length ? roles : ['customer']
}
// Locks written before 0.6.0 name the field the way the wire did then.
const decodeLocked = (s: string | null | undefined): LockableField[] =>
  parseJson<string[]>(s, [])
    .map((f) => (f === 'taxId' ? 'tax_id' : f))
    .filter((f): f is LockableField => (LOCKABLE_FIELDS as readonly string[]).includes(f))
const kindOf = (s: string | null | undefined): CustomerKind => (s === 'person' ? 'person' : 'company')

/** An address as the wire names it. Ones stored before 0.6.0 say `postalCode`. */
function toAddress(raw: string): Address | null {
  const a = parseJson<Record<string, string>>(raw, {})
  if ('postalCode' in a) {
    a['postal_code'] ??= a['postalCode']!
    delete a['postalCode']
  }
  return Object.keys(a).length ? (a as Address) : null
}

function toCustomer(r: CustomerRow): Customer {
  return {
    id: r.id,
    short_id: r.short_id,
    external_id: orNull(r.external_id),
    kind: kindOf(r.kind),
    roles: decodeRoles(r.roles),
    name: r.name,
    website: orNull(r.website ?? ''),
    locked_fields: decodeLocked(r.locked),
    email: orNull(r.email),
    phone: orNull(r.phone),
    tax_id: orNull(r.tax_id),
    currency: orNull(r.currency),
    address: toAddress(r.address),
    metadata: parseJson<Record<string, unknown>>(r.metadata, {}),
    created_at: r.created_at,
    updated_at: r.updated_at,
  }
}

/**
 * A raw event payload with its field names in snake_case. Events written
 * before 0.7.0 say `externalId`, `taxId`, `shortId`, `createdAt`; newer ones say
 * `external_id`, … History is not rewritten, so whatever reads a payload
 * itself reads both. Where a payload says both, the snake_case one is the one.
 */
export function snake(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(payload)) {
    const key = k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)
    if (key !== k && key in payload) continue
    out[key] = v
  }
  return out
}

/** The event payload that says everything a row says. */
function snapshotOf(r: CustomerRow) {
  return {
    external_id: r.external_id,
    name: r.name,
    email: r.email,
    phone: r.phone,
    tax_id: r.tax_id,
    currency: r.currency,
    address: r.address,
    metadata: r.metadata,
    kind: kindOf(r.kind),
    roles: encodeRoles(decodeRoles(r.roles)),
    website: r.website ?? '',
    locked: JSON.stringify(decodeLocked(r.locked)),
  }
}

export type Store = ReturnType<typeof createStore>

export function createStore(fb: FoldBase) {
  const scoped = (orgId: string) => {
    const t = fb.withTenant(orgId)
    return {
      q: t.withAuth({ uid: 'customers-service', role: 'admin' }),
      customers: t.catalog(CustomerEvents),
      links: t.catalog(LinkEvents),
      claims: t.catalog(ExternalIdEvents),
      events: (streamId: string, fromVersion: number) => t.readStream(streamId, { fromVersion, limit: 500 }),
      version: (streamId: string) => t.streamVersion(streamId).then((v) => v.version),
    }
  }

  // ── external ids: unique, even when two writes race ───────────────────────

  /** The stream that serializes claims on one external id of an organization: a hash, so any characters are fine. */
  const claimStream = (external_id: string) => `ext_${createHash('sha256').update(external_id).digest('hex').slice(0, 40)}`
  /** A claim nobody holds (the write that made it died) is taken over after this long. */
  const CLAIM_STALE_MS = 30_000

  /** The last event of a claim stream, and the version it stands at. */
  async function lastClaim(orgId: string, stream: string): Promise<{ version: number; last: { type: string; payload: Record<string, unknown> } | null }> {
    const { version, events } = scoped(orgId)
    const v = await version(stream)
    if (v === 0) return { version: 0, last: null }
    const [e] = await events(stream, v - 1)
    return { version: v, last: e ? { type: e.type, payload: e.payload as Record<string, unknown> } : null }
  }

  /**
   * Take the claim on an external id for a record, or say it is taken. Foldbase's expected version decides between two
   * writers: one gets the claim, the other a 409 and looks again. A claim held by a record that really has the id is
   * a refusal; one held by nobody (older than CLAIM_STALE_MS and no record has the id) is taken over.
   */
  async function claimExternalId(orgId: string, external_id: string, customer_id: string, audit: Audit): Promise<void> {
    const { claims, q } = scoped(orgId)
    const stream = claimStream(external_id)
    for (let attempt = 0; attempt < 4; attempt++) {
      const { version, last } = await lastClaim(orgId, stream)
      if (last?.type === 'ExternalIdClaimed') {
        const holder = String(snake(last.payload)['customer_id'] ?? '')
        if (holder === customer_id) return
        const held = (await q.query<CustomerRow>('customers', { where: { external_id: { eq: external_id } }, limit: 1 })).rows[0]
        if (held) throw new StoreError(409, 'external_id_taken', `Customer with external_id '${external_id}' already exists`)
        if (Date.now() - Number(last.payload['at'] ?? 0) < CLAIM_STALE_MS) {
          throw new StoreError(409, 'conflict', `Another write is claiming external_id '${external_id}' right now — retry`)
        }
      }
      try {
        await claims.emit(stream, version, 'ExternalIdClaimed', { external_id, customer_id, at: Date.now() }, audit)
        return
      } catch (err) {
        if (!(err instanceof FoldBaseError && err.status === 409)) throw err
      }
    }
    throw new StoreError(409, 'conflict', `external_id '${external_id}' is being claimed by other writes — retry`)
  }

  /** Give a claim back (the record changed or lost the id). Best effort: a claim left behind is taken over when stale. */
  async function releaseExternalId(orgId: string, external_id: string, customer_id: string, audit: Audit): Promise<void> {
    if (!external_id) return
    try {
      const { claims } = scoped(orgId)
      const stream = claimStream(external_id)
      const { version, last } = await lastClaim(orgId, stream)
      if (last?.type === 'ExternalIdClaimed' && String(last.payload['customer_id']) === customer_id) {
        await claims.emit(stream, version, 'ExternalIdReleased', { customer_id, at: Date.now() }, audit)
      }
    } catch { /* see above */ }
  }

  async function rowByRef(orgId: string, ref: string): Promise<CustomerRow | null> {
    const { q } = scoped(orgId)
    for (const field of ['id', 'short_id', 'external_id'] as const) {
      const res = await q.query<CustomerRow>('customers', { where: { [field]: { eq: ref } }, limit: 1 })
      if (res.rows[0]) return res.rows[0]
    }
    return null
  }

  /**
   * One page, newest first. The cursor is where the last row stood
   * (`created_at`, then `id`), so a walk neither skips nor repeats a record
   * when others are added meanwhile, which an offset cannot promise.
   */
  async function listCustomers(orgId: string, opts: ListCustomersOptions = {}): Promise<CustomerPage> {
    const { q } = scoped(orgId)
    const limit = opts.limit ?? 50
    // Rows from before 0.4.0 hold NULL in `kind` and `roles` and mean a
    // company that is a customer, so those two filters let NULL through.
    const where: unknown[] = []
    if (opts.kind === 'person') where.push({ kind: { eq: 'person' } })
    if (opts.kind === 'company') where.push({ or: [{ kind: { eq: 'company' } }, { kind: { eq: null } }] })
    if (opts.role === 'customer') where.push({ or: [{ roles: { like: '%,customer,%' } }, { roles: { eq: null } }] })
    else if (opts.role) where.push({ roles: { like: `%,${opts.role},%` } })
    if (opts.tax_id) where.push({ tax_id: { eq: opts.tax_id } })
    // `%` and `_` are LIKE's own; a search for them would match everything.
    const text = (opts.q ?? '').replace(/[%_]/g, '').trim()
    if (text) {
      const like = { like: `%${text}%` }
      where.push({ or: [{ name: like }, { email: like }, { website: like }, { tax_id: like }, { external_id: like }] })
    }
    const from = opts.cursor ? readCursor(opts.cursor) : null
    if (from) where.push({ or: [{ created_at: { lt: from.at } }, { and: [{ created_at: { eq: from.at } }, { id: { lt: from.id } }] }] })
    const res = await q.query<CustomerRow>('customers', {
      ...(where.length ? { where: (where.length === 1 ? where[0] : { and: where }) as never } : {}),
      sort: ['-created_at', '-id'],
      limit: limit + 1, // one more, to know whether there is a next page
      offset: from ? 0 : opts.offset ?? 0,
    })
    const rows = res.rows.slice(0, limit)
    const last = rows[rows.length - 1]
    return {
      customers: rows.map(toCustomer),
      next_cursor: res.rows.length > limit && last ? writeCursor(last.created_at, last.id) : null,
    }
  }

  /** Several records by id. Ids that name nothing are left out. */
  async function getMany(orgId: string, ids: string[]): Promise<Customer[]> {
    if (!ids.length) return []
    const { q } = scoped(orgId)
    const res = await q.query<CustomerRow>('customers', { where: { id: { in: ids } }, limit: ids.length })
    return res.rows.map(toCustomer)
  }

  /**
   * What happened in this organization's directory after `after`, oldest
   * first: the events themselves, thinned to what a follower needs to know
   * which records to read again. The position is foldbase's own sequence.
   */
  async function listChanges(orgId: string, opts: { after?: number; limit?: number; entity?: 'customer' | 'link' } = {}): Promise<ChangesPage> {
    const after = opts.after ?? 0
    const events = await fb.withTenant(orgId).readAll({
      fromGlobalSeq: after,
      limit: opts.limit ?? 100,
      type: opts.entity === 'link' ? 'customer_link' : 'customer',
    })
    const last = events[events.length - 1]
    return {
      changes: events.map((e) => ({ seq: e.globalSeq, type: e.type, id: e.streamId, actor: e.actor, at: e.recordedAt })),
      cursor: String(last ? last.globalSeq : after),
    }
  }

  async function getCustomer(orgId: string, ref: string): Promise<Customer | null> {
    const row = await rowByRef(orgId, ref)
    return row ? toCustomer(row) : null
  }

  async function getByExternalId(orgId: string, externalId: string): Promise<Customer | null> {
    const { q } = scoped(orgId)
    const res = await q.query<CustomerRow>('customers', { where: { external_id: { eq: externalId } }, limit: 1 })
    return res.rows[0] ? toCustomer(res.rows[0]) : null
  }

  async function createCustomer(orgId: string, input: CreateCustomerInput, audit: Audit): Promise<Customer> {
    const { customers } = scoped(orgId)
    if (input.external_id) {
      const dup = await getByExternalId(orgId, input.external_id)
      if (dup) throw new StoreError(409, 'external_id_taken', `Customer with external_id '${input.external_id}' already exists`)
    }
    const id = CustomerEvents.newId()
    const now = Date.now()
    if (input.external_id) await claimExternalId(orgId, input.external_id, id, audit)
    await customers.emit(id, 0, 'CustomerCreated', {
      external_id: input.external_id ?? '',
      name: input.name,
      email: input.email ?? '',
      phone: input.phone ?? '',
      tax_id: input.tax_id ?? '',
      currency: input.currency ?? '',
      address: input.address ? JSON.stringify(input.address) : '{}',
      metadata: input.metadata ? JSON.stringify(input.metadata) : '{}',
      kind: input.kind ?? 'company',
      roles: encodeRoles(input.roles?.length ? input.roles : ['customer']),
      website: input.website ?? '',
      locked: '[]',
      short_id: generateShortId(),
      at: now,
    }, audit).catch(async (err) => { if (input.external_id) await releaseExternalId(orgId, input.external_id, id, audit); throw err })
    return (await getCustomer(orgId, id))!
  }

  /**
   * Change a record. A field a person has locked is left as it is and named in
   * `skipped_fields`; the rest of the write goes through. `unlock` is applied
   * before the write and `lock` after it, so "unlock and change" and "set and
   * lock" are each one request.
   */
  async function updateCustomer(orgId: string, ref: string, patch: UpdateCustomerInput, audit: Audit): Promise<UpdateResult> {
    const row = await rowByRef(orgId, ref)
    if (!row) throw new StoreError(404, 'not_found')
    const { customers, version } = scoped(orgId)
    const expected = await version(row.id) // OCC base — captured before the work

    const lockedNow = new Set(decodeLocked(row.locked))
    for (const f of patch.unlock ?? []) lockedNow.delete(f)
    // What this write may not touch: locked before it, and not unlocked by it. A clear is a write like any other.
    const held = new Set(lockedNow)
    const skipped_fields = LOCKABLE_FIELDS.filter((f) => patch[f] !== undefined && held.has(f))
    for (const f of patch.lock ?? []) lockedNow.add(f)
    const locked = JSON.stringify(LOCKABLE_FIELDS.filter((f) => lockedNow.has(f)))

    // A value for a text column: left alone when not named or locked, '' (no value) when `null`, else what was sent.
    const text = (f: 'name' | 'email' | 'phone' | 'tax_id' | 'currency' | 'website', current: string): string => {
      const v = patch[f]
      return v === undefined || held.has(f) ? current : v === null ? '' : v
    }

    const newExternal = patch.external_id === undefined ? row.external_id : patch.external_id === null ? '' : patch.external_id
    if (newExternal && newExternal !== row.external_id) {
      const dup = await getByExternalId(orgId, newExternal)
      if (dup) throw new StoreError(409, 'external_id_taken', `Customer with external_id '${newExternal}' already exists`)
    }
    const mergedMeta = patch.metadata
      ? { ...parseJson<Record<string, unknown>>(row.metadata, {}), ...patch.metadata }
      : parseJson<Record<string, unknown>>(row.metadata, {})
    // An address is merged part by part: a part sent is set, a part sent as null is cleared, the rest stays.
    // `address: null` clears all of it. Locked: left as it is.
    let address = row.address
    if (patch.address !== undefined && !held.has('address')) {
      const merged: Record<string, string> = patch.address === null ? {} : { ...(toAddress(row.address) ?? {}) }
      for (const [k, v] of Object.entries(patch.address ?? {})) { if (v === null) delete merged[k]; else if (v !== undefined) merged[k] = v }
      address = JSON.stringify(merged)
    }

    const before = snapshotOf(row)
    const after = {
      external_id: newExternal,
      name: text('name', row.name),
      email: text('email', row.email),
      phone: text('phone', row.phone),
      tax_id: text('tax_id', row.tax_id),
      currency: text('currency', row.currency),
      address,
      metadata: JSON.stringify(mergedMeta),
      kind: patch.kind ?? before.kind,
      roles: patch.roles?.length ? encodeRoles(patch.roles) : before.roles,
      website: text('website', before.website),
      locked,
    }
    // A write that only named locked fields changes nothing, and says so.
    const changed = (Object.keys(after) as Array<keyof typeof after>).some((k) => after[k] !== before[k])
    if (changed) {
      const claiming = !!newExternal && newExternal !== row.external_id
      if (claiming) await claimExternalId(orgId, newExternal, row.id, audit)
      await customers.emit(row.id, expected, 'CustomerUpdated', { ...after, at: Date.now() }, audit).catch(async (err) => {
        if (claiming) await releaseExternalId(orgId, newExternal, row.id, audit)
        return onConflict(err)
      })
      if (row.external_id && row.external_id !== newExternal) await releaseExternalId(orgId, row.external_id, row.id, audit)
    }
    return { customer: (await getCustomer(orgId, row.id))!, skipped_fields }
  }

  async function archiveCustomer(orgId: string, ref: string, audit: Audit): Promise<void> {
    const row = await rowByRef(orgId, ref)
    if (!row) throw new StoreError(404, 'not_found')
    const { customers, version } = scoped(orgId)
    const expected = await version(row.id)
    await customers.emit(row.id, expected, 'CustomerArchived', {}, audit).catch(onConflict)
    if (row.external_id) await releaseExternalId(orgId, row.external_id, row.id, audit)
  }

  /**
   * Bring an archived record back. Archiving removed its row, so the record is
   * read from its own events and written back whole. By id only: an archived
   * record has no short id or external id to be found by.
   */
  async function restoreCustomer(orgId: string, id: string, audit: Audit): Promise<Customer> {
    const { customers, events } = scoped(orgId)
    let state: Record<string, unknown> | null = null
    let archived = false
    let createdAt = 0
    let shortId = ''
    let at = 0
    for (;;) {
      const page = await events(id, at)
      for (const e of page) {
        at = e.version
        if (e.streamType !== 'customer') throw new StoreError(404, 'not_found')
        if (e.type === 'CustomerArchived') { archived = true; continue }
        // Each payload in snake_case before it is merged: the stream may hold
        // events of both spellings, and a later `externalId` must replace an
        // earlier `external_id`, not sit beside it.
        const payload = snake(e.payload)
        if (e.type === 'CustomerCreated') { createdAt = Number(payload['at']); shortId = String(payload['short_id']) }
        state = { ...(state ?? {}), ...payload }
        archived = false
      }
      if (page.length < 500) break
    }
    if (!state) throw new StoreError(404, 'not_found')
    if (!archived) throw new StoreError(409, 'not_archived', 'This record is not archived')
    const s = state as Record<string, string | undefined>
    if (s['external_id']) {
      const dup = await getByExternalId(orgId, s['external_id'])
      if (dup) throw new StoreError(409, 'external_id_taken', `Another record now has external_id '${s['external_id']}'`)
      await claimExternalId(orgId, s['external_id'], id, audit)
    }
    await customers.emit(id, at, 'CustomerRestored', {
      external_id: s['external_id'] ?? '',
      name: s['name'] ?? '',
      email: s['email'] ?? '',
      phone: s['phone'] ?? '',
      tax_id: s['tax_id'] ?? '',
      currency: s['currency'] ?? '',
      address: s['address'] ?? '{}',
      metadata: s['metadata'] ?? '{}',
      kind: kindOf(s['kind']),
      roles: encodeRoles(decodeRoles(s['roles'])),
      website: s['website'] ?? '',
      locked: s['locked'] ?? '[]',
      short_id: shortId,
      created_at: createdAt,
      at: Date.now(),
    }, audit).catch(async (err) => { if (s['external_id']) await releaseExternalId(orgId, s['external_id'], id, audit); return onConflict(err) })
    return (await getCustomer(orgId, id))!
  }

  // ── links: which person is at which company ───────────────────────────────

  async function toLinks(orgId: string, rows: LinkRow[]): Promise<CustomerLink[]> {
    if (!rows.length) return []
    const { q } = scoped(orgId)
    const ids = [...new Set(rows.flatMap((r) => [r.person_id, r.company_id]))]
    const parties = await q.query<CustomerRow>('customers', { where: { id: { in: ids } }, limit: ids.length })
    const byId = new Map(parties.rows.map((r) => [r.id, { id: r.id, short_id: r.short_id, name: r.name }]))
    // A link whose other side is archived is not shown; it returns with the record.
    return rows.flatMap((r) => {
      const person = byId.get(r.person_id)
      const company = byId.get(r.company_id)
      return person && company ? [{ id: r.id, person, company, title: orNull(r.title), created_at: r.created_at }] : []
    })
  }

  async function listLinks(orgId: string, ref: string): Promise<CustomerLink[]> {
    const row = await rowByRef(orgId, ref)
    if (!row) throw new StoreError(404, 'not_found')
    const { q } = scoped(orgId)
    const res = await q.query<LinkRow>('customer_links', {
      where: { or: [{ person_id: { eq: row.id } }, { company_id: { eq: row.id } }] },
      sort: ['created_at'],
      limit: 500,
    })
    return toLinks(orgId, res.rows)
  }

  async function addLink(orgId: string, ref: string, input: { to: string; title?: string }, audit: Audit): Promise<CustomerLink> {
    const [a, b] = await Promise.all([rowByRef(orgId, ref), rowByRef(orgId, input.to)])
    if (!a) throw new StoreError(404, 'not_found')
    if (!b) throw new StoreError(404, 'link_target_not_found', `No record '${input.to}'`)
    const person = [a, b].find((r) => kindOf(r.kind) === 'person')
    const company = [a, b].find((r) => kindOf(r.kind) === 'company')
    if (!person || !company) throw new StoreError(422, 'link_needs_person_and_company', 'A link joins one person and one company')
    const { q, links } = scoped(orgId)
    const dup = await q.query<LinkRow>('customer_links', {
      where: { and: [{ person_id: { eq: person.id } }, { company_id: { eq: company.id } }] },
      limit: 1,
    })
    if (dup.rows[0]) throw new StoreError(409, 'link_exists', 'These two are already linked')
    const id = LinkEvents.newId()
    await links.emit(id, 0, 'LinkCreated', {
      person_id: person.id, company_id: company.id, title: input.title ?? '', at: Date.now(),
    }, audit)
    return (await linkOf(orgId, a.id, id))!
  }

  /** A link, only if `customerId` is one of its two sides. */
  async function linkOf(orgId: string, customerId: string, linkId: string): Promise<CustomerLink | null> {
    const { q } = scoped(orgId)
    const res = await q.query<LinkRow>('customer_links', { where: { id: { eq: linkId } }, limit: 1 })
    const row = res.rows[0]
    if (!row || (row.person_id !== customerId && row.company_id !== customerId)) return null
    return (await toLinks(orgId, [row]))[0] ?? null
  }

  async function ownLink(orgId: string, ref: string, linkId: string) {
    const row = await rowByRef(orgId, ref)
    if (!row) throw new StoreError(404, 'not_found')
    if (!(await linkOf(orgId, row.id, linkId))) throw new StoreError(404, 'link_not_found')
    return row
  }

  async function retitleLink(orgId: string, ref: string, linkId: string, title: string, audit: Audit): Promise<CustomerLink> {
    const row = await ownLink(orgId, ref, linkId)
    const { links, version } = scoped(orgId)
    await links.emit(linkId, await version(linkId), 'LinkRetitled', { title, at: Date.now() }, audit).catch(onConflict)
    return (await linkOf(orgId, row.id, linkId))!
  }

  async function removeLink(orgId: string, ref: string, linkId: string, audit: Audit): Promise<void> {
    await ownLink(orgId, ref, linkId)
    const { links, version } = scoped(orgId)
    await links.emit(linkId, await version(linkId), 'LinkRemoved', {}, audit).catch(onConflict)
  }

  return {
    listCustomers, getMany, listChanges, getCustomer, getByExternalId, createCustomer, updateCustomer, archiveCustomer, restoreCustomer,
    listLinks, addLink, retitleLink, removeLink,
  }
}
