# Changelog

customers-service and `@baseworks/customers` (`clients/ts`).

## 0.9.2

- Security: hono 4.13.24, @hono/node-server 1.19.19; advisories GHSA-h7mg-cq63-vhpq (RegExpRouter skips wildcard middleware), GHSA-4m76-xfj5-7975 (`mount()` bypass), GHSA-46wx-v44x-9hh2, GHSA-4h7h-rv7c-7m2v, GHSA-hxh3-vqpv-xpqv, GHSA-5r4p-p66f-jhc7, GHSA-3gg2-335m-rxc6 (hono); GHSA-jpvv-r467-5p4w (@hono/node-server, backslash as a path separator). No API change; a request whose path holds a raw backslash is now answered 400.

## 0.9.1 (@baseworks/customers 0.8.2)

No service change; the version moves with the client.

- **MCP:** `customers_list` follows the realm's paging rule: `limit` default 100, max 500 (was 25, max 100), `cursor` in,
  `next` out. `next_cursor` is still answered with the same value, deprecated.
