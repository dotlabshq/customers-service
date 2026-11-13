# customers-service

A per-org **customer directory** capability service in the baseworks plane
(ADR-010). Foldbase-backed, org-scoped (tenant = org id), org membership enforced
via org-service (the PDP).

- **Client / CLI**: [`@baseworks/customers`](./clients/ts) (published to npm).
- **Runtime**: Hono + `@baseworks/sdk` (`createEnv`) over one shared foldbase.

**In the local realm:** port 3008, published by the gateway at `/v1/customers`.
From the workspace root: `just start customers` · `just logs customers` · `just restart customers`.
See the workspace [README](../../README.md) for the whole map and
[AGENTS.md](../../AGENTS.md) for the rules every service here follows.

## Surfaces

The mounts follow workspace ADR 0003:

| Mount | What | Published |
|---|---|---|
| `/api` | the API | at `/v1/customers`; the gateway replaces the prefix |
| `/healthz` | liveness | never; internal network only |

`/ui` (pages) and `/_` (internal routes) are the other two mounts; this service
has neither yet. The API is also still mounted at the root and under `/v1`, for
direct callers that have not moved to `/api`; those mounts will be removed.

All routes require `Authorization: Bearer <identity-jwt>` + `X-Org-Id: <org>`.

| Method | Path (under `/api`) | Permission | |
|---|---|---|---|
| `GET` | `/customers` | `customer.read` | list, search, several by id; see below |
| `GET` | `/customers/:ref` | `customer.read` | by id / short_id |
| `POST` | `/customers` | `customer.write` | create |
| `PATCH` | `/customers/:ref` | `customer.write` | update |
| `DELETE` | `/customers/:ref` | `customer.archive` | archive |
| `POST` | `/customers/:id/restore` | `customer.archive` | bring an archived record back |
| `GET` | `/customers/:ref/links` | `customer.read` | who is at this company, or where this person is |
| `POST` | `/customers/:ref/links` | `customer.write` | link to another record: `{ to, title? }` |
| `PATCH` · `DELETE` | `/customers/:ref/links/:linkId` | `customer.write` | change the title, remove the link |
| `GET` | `/changes` | `customer.read` | what changed, for a service keeping in step |
| `GET` | `/.well-known/service` · `/openapi.yaml` | none | as every service |


`GET /customers` takes:

- `?kind=company|person`, `?role=<role>`, `?tax_id=` — filters, combinable.
- `?q=` — text in name, email, website, tax id or external id.
- `?limit=` (50, at most 500) and `?cursor=` — the answer carries `next_cursor`
  (null on the last page); pass it back to continue. A walk by cursor neither
  skips nor repeats a record when others are added meanwhile. `?offset=` still
  works and is ignored when a cursor is given.
- `?ids=a,b,c` — those records in one request (at most 100); ids that name
  nothing are left out.
- `?external_id=` — the one record, or 404.

**The change feed.** `GET /changes?after=<cursor>&limit=` answers
`{ changes: [{ seq, type, id, actor, at }], cursor }`, oldest first: the
record events of this organization (`CustomerCreated`, `CustomerUpdated`,
`CustomerArchived`, `CustomerRestored`). It says *that* a record changed, not
what it is now: read those with `?ids=`. Keep `cursor` and pass it as `after`
next time; with nothing new it comes back unchanged. Start with no `after` for
everything. `?entity=link` reads the links' feed instead (`LinkCreated`,
`LinkRetitled`, `LinkRemoved`).

Since 0.7.0 each event's `actor` is who acted as every record names them:
`user:<id>`, `agent:<name>@<handle>`, `machine:<name>@<org id>` or
`service:<name>` (it was the acting person's id before). The full envelope is on
the stored event (`metadata.audit`), not in the feed.

## The record

The wire is snake_case, as everywhere in the realm (ADR-043). Before 0.6.0
this service spoke camelCase; a request that still names `externalId`, `taxId`
or `postalCode` is read as it meant, for now. Answers are snake_case only.

Since 0.7.0 the same holds in code (workspace ADR 0003): properties of objects
and types, the auth object (`auth.user_id`), Hono context keys (`org_id`,
`org_role`, `request_id`) and stored event payloads. Local variables, functions
and types keep TypeScript naming. The GraphQL schema keeps its own camelCase.

### Event payloads are snake_case (0.7.0)

Payload fields are `snake_case` (`external_id`, `tax_id`, `short_id`,
`created_at`, `person_id`, `company_id`); event type names and stream types are
unchanged. History is not rewritten: events written by 0.6 and before keep
their camelCase payloads, and foldbase (the build with the snake_case fallback,
`fcbd79f`) reads a snake_case path from a camelCase payload when the snake_case
key is absent, so the projection folds both. `restoreCustomer`, which merges a
record's raw payloads itself, converts each payload to snake_case before merging,
so a stream that holds both spellings restores in order.

**Rollback.** A release that writes snake_case payloads must not be rolled back
to one that does not: 0.6 reads the newer events as NULL columns (`external_id`,
`tax_id`, `short_id` …) until the next rebuild under 0.7. Roll forward.

### Every event says who acted (0.7.0)

Every write takes an `audit` (`auditOf(c, { org_id })` from
`@baseworks/auth/hono`): the event's `actor` is the actor string, `metadata.audit`
is the envelope (`kind`, `actor`, `actor_id`, `on_behalf_of`, `via`,
`credential_id`, `client`, `org_id`, `request_id`) and the correlation id is the
request id. An agent's write is the agent's, with the person it acts for in
`on_behalf_of`; an organization's key is `machine:<name>@<org id>`; a person by
API token is the person with `via: token` and the token's `credential_id`.

### Deprecated names

`@baseworks/customers` 0.6.0 still reads `baseUrl` and `orgId` beside `base_url`
and `org_id`: invoice, pay, stripe and billing build their client the old way.
`@baseworks/auth` 2.3.0 and `@baseworks/org` 2.6.0 keep setting the camelCase
context keys and auth fields for the services that have not moved; customers
reads only the new names. They go when the last service has moved.

The directory is generic: the same record serves billing, accounting and a
CRM, so it says who a party is and nothing about what a product does with it.

| Field | |
|---|---|
| `name` | required |
| `kind` | `company` (default) or `person` |
| `roles` | a set of `customer`, `supplier`, `employee`, `partner`; default `[customer]`. Replaced whole on update |
| `email`, `phone`, `website`, `tax_id`, `currency`, `address` | optional |
| `external_id` | the id in the user's own third-party system. One per record, unique in the org. Anything more goes in `metadata` |
| `metadata` | free JSON, merged on update; the product's own |
| `locked_fields` | read only; see below |

A consumer stores only the record's `id` and reads the profile here; it does
not write its own ids into the record.

**Locked fields.** A person can lock `name`, `email`, `phone`, `website`,
`tax_id`, `currency` or `address`: `PATCH { "lock": ["name"] }`. A later write
that names a locked field leaves it as it is, applies the rest, and answers
with `skipped_fields`. `unlock` is applied before the write and `lock` after it,
so "unlock and change" and "set and lock" are each one request. Only a person who
signed in locks or unlocks: an agent (including one connected by OAuth), an
organization's key, a person's API token, a legacy assistant token and a service
are all answered `403 person_only`, and nothing is written (0.9; before it, only
a service was refused). A `lock` in a create is ignored.

**Clearing.** In a `PATCH`, `null` clears `website`, `email`, `phone`, `tax_id`,
`external_id`, an address part, or the whole `address`: `{ "email": null }`.
`name`, `kind`, `roles` and `currency` cannot be cleared (`400`). A lock holds
against a clear exactly as against a set (the field is skipped and named in
`skipped_fields`; a person can `unlock` and clear in one request). The address is
**merged part by part** since 0.9 (before, a sent address replaced the whole):
a part sent is set, a part sent as `null` is cleared, a part left out stays.
The stored event is the whole snapshot as always, with a cleared field as `''`
(the model's "no value", the same as a create without it); the answer and the
projections say `null`. Clearing `external_id` frees it for another record. The
client's `UpdateCustomerInput`, the MCP `customers_update` tool and the CLI
(`customers update <ref> --clear email --clear external_id`) take it.

**External ids are unique even when writes race** (0.9). An id is claimed through
its own stream (`ext_<hash>`, aggregate `external_id`, written with an expected
version) before the record is written, and released when the record changes,
clears or archives it; of two simultaneous writers one gets the claim and the
other `409 external_id_taken` (or `409 conflict`, "retry", while the winner is
still writing). A claim nobody holds (the writing process died after claiming) is
taken over after 30 seconds. Ids written before 0.9 have no claim and are still
caught by the read before it. Rollback to 0.8 is safe (it ignores the claims).

**Archive and restore.** Archiving removes the record from every read; its
events stay. `POST /customers/:id/restore` writes it back whole, under the
same id and short id, with its locks. By id only, and refused (`409`) while
another record holds its `external_id`.

**Links.** A link joins one person and one company, with an optional `title`
(what the person is there). Each pair once; a person can be at several
companies. Either side lists it. A link to an archived record is not shown
and returns with the record.

Records written before 0.4.0 carry none of the new fields and read as a
company that is a customer, with nothing locked.

## Permissions

The code names a permission, never a role. At boot the service registers its
actions with org-service as the app `customers` (`src/lib/org.ts`):

| Action | Asks for |
|---|---|
| `customer.read` | viewer, read access |
| `customer.write` | member, write access |
| `customer.archive` | member, write access |

For each request it asks org-service, with the caller's own token, which of
these the person may do in the organization, keeps the answer for a few seconds
and tests it with `can()`. A missing permission is `403` with the permission
named; org-service not answering is `502`. **Until the registration succeeds a
person is refused everything**, so in a realm on ES256 the service needs its
own client at auth-service (see Env). A **service token** acts as itself and is
not asked about; which services may do what is not narrowed yet.

## Webhooks (0.8.0)

Which events leave the realm as webhooks is declared in
`@baseworks/customers/webhooks` (`CUSTOMERS_WEBHOOKS`, workspace ADR 0005)
and registered with webhooks-service at boot, as this service, when
`WEBHOOKS_SERVICE_URL` is set. This service sends nothing itself:
webhooks-service follows foldbase and shapes each payload from the row.

| Type | From | Payload |
|---|---|---|
| `customer.created`, `customer.updated`, `customer.restored` | `CustomerCreated`, `CustomerUpdated`, `CustomerRestored` | the customer as `read_customers` holds it: `short_id`, `external_id`, `kind`, `roles`, `name`, `email`, `phone`, `tax_id`, `website`, `currency`, `address`, `created_at`, `updated_at` |
| `customer.archived` | `CustomerArchived` | its id only (the row is gone) |
| `customer_link.created`, `customer_link.updated` | `LinkCreated`, `LinkRetitled` | `person_id`, `company_id`, `title`, `created_at`, `updated_at` |
| `customer_link.removed` | `LinkRemoved` | its id only |

Reading any of them needs `customer.read`. `metadata` and `locked` are left
out on purpose; a column added to the table later stays in until it is
named in the catalog. The suite checks the catalog against the events, so a
renamed event fails here.

## The org is resolved, not taken at its word

`X-Org-Id` may name an organization by id, slug or short id (ADR-042 §3) — a
console sends the id it has, a CLI that ran `use acme` sends the slug. The org
id is also the storage tenant, so using the header verbatim would give one
organization two directories, depending on which client wrote last.

The PDP answers with the scope it resolved, and that canonical id is what this
service stores against. A **service token** skips the membership check, and
therefore skips that resolution: a service must name the org by its id.

## Env

- `FOLDBASE_URL` (or `FOLDBASE_SERVICE_URL`) — the shared foldbase.
- `ORG_SERVICE_URL` — org-service's own address (not a gateway's): membership,
  permissions, and the registration at `/_/apps/register`.
- `AUTH_URL`, `CUSTOMERS_SERVICE_CLIENT_SECRET` (and `CUSTOMERS_SERVICE_CLIENT_ID`,
  default `customers`) — the service's own identity for that registration, from
  auth-service's `AUTH_SERVICE_CLIENTS`. Without them it signs with `JWT_SECRET`,
  which only a realm still on the shared secret accepts.
- `CUSTOMERS_PERMISSION_CACHE_SECONDS` — how long an answer is kept; default 15. The memory is keyed on the credential (`credentialKey(principal)` + organization), never on the person: a session and a read-only token of one person do not share an answer (0.6.1).
- `JWT_SECRET` — legacy HS256 realm secret, accepted while set. A realm on
  ES256 sets `AUTH_JWKS_URI` (plus `AUTH_ISSUER` / `AUTH_AUDIENCE`) instead.
- `PORT` (3008 in the dev realm).

See `.env.example`.

## Run

In the workspace realm, behind the dev gateway on `:8080`:

```bash
pnpm dev:customers   # this service on :3008
pnpm proxy           # the gateway publishes it at /v1/customers
bw customers         # and the CLI reaches it there
```

`pnpm test` boots a real foldbase on an in-memory SQLite and stands in for
org-service, so the membership gate is exercised rather than stubbed away.

Build/publish the image with the justfile:

```bash
just build-docker 0.1.0   # → ghcr.io/dotlabshq/customers-service:0.1.0
just release-docker 0.1.0 # build + push
```
