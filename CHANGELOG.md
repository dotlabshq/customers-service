# Changelog

customers-service and `@baseworks/customers` (`clients/ts`).

## 0.11.2

- The image upgrades busybox (CVE-2026-124747 in the base image's 1.38.0-r9).
- The node:22-alpine base image moves to digest `83d923b`.
- No change to the service.

## 0.11.1

- **The image says its own version.** `/.well-known/service` answered `"version": "0.0.0"`, because the image did not
  hold the service's `package.json`; it does now.
- **`/openapi.yaml` is served from the image.** It answered 404 for the same reason.
- CI and the image release start the image and check both before it is pushed.
- Dependency updates since 0.11.0: `@hono/zod-validator` 0.9.1.

## @baseworks/customers 0.8.4 (client only; the service stays 0.11.0)

- Pins `@baseworks/mcp` 0.3.2 (an MCP endpoint answers `GET` with 405 instead of hanging), which depends on
  `@baseworks/auth` 3.1.0: a product on auth 3.1 holds one auth copy. No API change; the siblings stay
  `@baseworks/foldbase` 0.3.0 and `@baseworks/webhooks` 0.2.0.

## 0.11.0

Workspace ADR 0014 and Flect RFC-0023: inside a realm a service is reached by its name. A minor: a
deployment that sets its addresses keeps working unchanged. The client `@baseworks/customers` is unchanged.

**Needs:** `@baseworks/auth` 3.1.0.

- **The image defaults the other services to their names**: `AUTH_SERVICE_URL=http://auth:3000`, `ORG_SERVICE_URL=http://org:3000`, `FOLDBASE_SERVICE_URL=http://foldbase:3001`. In a compose file
  and in a Flect scope (RFC-0023) the service name is the host name, so a realm sets no addresses. Any of them
  can still be set; a value that is present but empty means that service is not there.
- **auth's settings have defaults** (from `@baseworks/auth` 3.1): `AUTH_URL` is `<AUTH_SERVICE_URL>/api`,
  `AUTH_JWKS_URI` is under it, `AUTH_ISSUER` is `APP_PUBLIC_URL`. Set `APP_PUBLIC_URL`, or the issuer is not
  checked (a warning at boot says so).
- **The image carries its public routes as Traefik labels** (`/v1/customers`), for a gateway that reads
  them from Docker. Flect ignores them; `expose` in `flect.toml` is as before.
- `WEBHOOKS_SERVICE_URL` has no default: without it no events are sent, as before.

- Tried locally in containers on 2026-12-14 with no address settings at all.

## @baseworks/customers 0.8.3 (client only; the service stays 0.10.0)

- Pins `@baseworks/mcp` 0.3.1, which depends on `@baseworks/auth` 3.0.0 (workspace ADR 0013): a product on auth 3.0 holds
  one auth copy. No API change.
- Published with the current siblings, as every release is: `@baseworks/foldbase` 0.3.0 (was 0.2.0; the client uses
  only `defineAggregate` and `defineProjection`, unchanged) and `@baseworks/webhooks` 0.2.0.
- Publish after `@baseworks/mcp` 0.3.1 is on npm: the release pins the latest published mcp.

## 0.10.0

Workspace ADR 0013, step 3, stage 1: no shared secret in customers, its foldbase token from auth, and service callers
named per action. A minor: every setting a running realm has keeps working; what is deprecated goes in 1.0. The client
(`@baseworks/customers`) does not change.

**Needs:** `@baseworks/auth` 3.0 (realm tokens are verified through `AUTH_JWKS_URI` only; `JWT_SECRET` is not read);
org-service 0.12 or later (the manifest now carries `services`). Only without `FOLDBASE_TOKEN`: auth-service 2.9.0 or
later listing customers for the foldbase audience (`AUTH_SERVICE_AUDIENCES=foldbase=…,customers`), and foldbase 0.6.0
verifying through auth's JWKS (`FOLDBASE_JWKS_URI`, `FOLDBASE_JWT_ISSUER`). Only with `SERVICE_PRIVATE_KEY`:
auth-service 2.10.0 with customers' public key in `AUTH_SERVICE_KEYS`.

- **Identity.** customers' own token (registering with org-service and webhooks-service) comes from `serviceIdentity()`
  in `@baseworks/auth/service-token`: `SERVICE_PRIVATE_KEY` (a key pair, method B) when set, else
  `CUSTOMERS_SERVICE_CLIENT_SECRET` (method A), as before. The `JWT_SECRET` fallback that signed its token locally is
  gone (removed from `@baseworks/auth` in 3.0); nothing in customers' code reads `JWT_SECRET` (a test checks).
- **foldbase token.** `FOLDBASE_TOKEN` is **deprecated**: set, it is used as before and the boot logs one line saying
  so. Unset, customers asks auth for a token for audience `foldbase` with the same credential, per request through the
  foldbase client and renewed before it ends. Neither a token nor a credential: no token, for a foldbase without auth.
- **Boot.** The projections are registered with foldbase in the background, retried (1 s doubling to 30 s) until it
  works, instead of awaited before serving. Until then the API answers `503 { error: "not_ready" }` with
  `Retry-After: 5`. `/healthz` stays 200 and adds `ready: true|false`; the new `/readyz` answers 200 when ready and the
  same 503 before.
- **Service callers (ADR 0013 D6).** A service calling as itself is no longer passed on every route. Each action in
  `CUSTOMERS_ACTIONS` names who may: `customer.read` and `customer.write` stripe and `product` (the realm's product
  backend, matched only through `SERVICE_CALLERS=product:<client id>`, e.g. `product:driptab`); `customer.archive`
  nobody. pay, invoice and billing forward their caller's realm token, so customers sees stripe or the product there,
  not them. **Stage 1:** an unlisted call is still allowed and logged as one JSON line `event:
  service_call_not_listed`; `ENFORCE_SERVICE_ACTIONS=1` refuses it with `403 { error: "forbidden", reason:
  "service_not_allowed", permission }`. 1.0 refuses by default. Rules about data are unchanged (a service may not
  claim or clear a lock: `person_only`).
- **Removed in 1.0** (not now): `FOLDBASE_TOKEN`; allowing an unlisted service call.
- Tests: tokens are ES256, verified through a local JWKS (`@baseworks/auth/testing`); the realm, OAuth and MCP e2e
  boot foldbase 0.6.0 with `FOLDBASE_REQUIRE_JWKS=1` against the real auth-service code, and customers has no
  `FOLDBASE_TOKEN` there. The OAuth e2e follows auth-service 2.8 (the consent form names the agent the connection works
  as; the connection's events carry that agent as actor with the connection as `act`; consent is remembered only for a
  person in at most one organization) and iam-service 0.12.2 (Connections listed apart from agents): its 16 failures
  were the tests, not customers.

## 0.9.2

- Security: hono 4.13.24, @hono/node-server 1.19.19; advisories GHSA-h7mg-cq63-vhpq (RegExpRouter skips wildcard middleware), GHSA-4m76-xfj5-7975 (`mount()` bypass), GHSA-46wx-v44x-9hh2, GHSA-4h7h-rv7c-7m2v, GHSA-hxh3-vqpv-xpqv, GHSA-5r4p-p66f-jhc7, GHSA-3gg2-335m-rxc6 (hono); GHSA-jpvv-r467-5p4w (@hono/node-server, backslash as a path separator). No API change; a request whose path holds a raw backslash is now answered 400.

## 0.9.1 (@baseworks/customers 0.8.2)

No service change; the version moves with the client.

- **MCP:** `customers_list` follows the realm's paging rule: `limit` default 100, max 500 (was 25, max 100), `cursor` in,
  `next` out. `next_cursor` is still answered with the same value, deprecated.
