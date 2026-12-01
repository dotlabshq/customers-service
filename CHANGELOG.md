# Changelog

customers-service and `@baseworks/customers` (`clients/ts`).

## 0.9.1 (@baseworks/customers 0.8.2)

No service change; the version moves with the client.

- **MCP:** `customers_list` follows the realm's paging rule: `limit` default 100, max 500 (was 25, max 100), `cursor` in,
  `next` out. `next_cursor` is still answered with the same value, deprecated.
