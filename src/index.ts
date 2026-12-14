import { serviceBases } from '@baseworks/auth/gateway'
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { logger } from 'hono/logger'
import { createEnv } from '@baseworks/sdk'
import { createApp } from './app.js'
import { keepRegistering } from '@baseworks/webhooks/catalog'
import { CUSTOMERS_WEBHOOKS } from '@baseworks/customers/webhooks'
import { orgAccess, registerWithOrg } from './lib/org.js'
import { customersFoldbase, registerDefinitionsWithRetry } from './lib/foldbase.js'
import { readiness } from './lib/ready.js'

const env = createEnv()

// org-service decides. Every request verifies membership there and asks what
// the caller may do. Its own address (`ORG_SERVICE_URL`, or the older `ORG_URL`),
// else the realm's gateway (`BASEWORKS_GATEWAY`): `/v1/org` for its API and
// `/_/org` for the registration, which is internal.
const orgBases = serviceBases('org', { ...process.env, ORG_SERVICE_URL: process.env['ORG_SERVICE_URL'] ?? process.env['ORG_URL'] })
if (!orgBases) throw new Error('org-service is not configured: set BASEWORKS_GATEWAY or ORG_SERVICE_URL (needed for org membership checks)')
const orgBaseUrl = orgBases.api

const root = new Hono()
root.use('*', logger())
// What a person may do here is org-service's to say. This service tells it
// what its actions ask for, in the background: it does not wait and does not
// fail without it, and until it succeeds people are refused.
const org = orgAccess(orgBaseUrl, process.env, undefined, orgBases.internal)
// Private foldbase sibling. Customers are per-org, so the store overrides the
// tenant per request (`withTenant(orgId)`); the base client is used only for the
// tenant-independent projection registration below. Its token: a fixed
// FOLDBASE_TOKEN (deprecated) or, without one, a token from auth for audience
// `foldbase`, on the same credential as `org` (ADR 0013).
const { fb } = customersFoldbase(org.tokens)
// In the background, like the registration with org: auth or foldbase may not be up yet. Until it has
// worked the API answers 503 not_ready (Retry-After) and /readyz says so; /healthz stays 200.
const ready = readiness({ service: 'customers-service', waiting_for: 'its projections are not registered with foldbase yet' })
void registerDefinitionsWithRetry(fb, { ready })
root.route('/', createApp(fb, orgBaseUrl, { org, ready }))
void registerWithOrg(org)

// Which events leave the realm as webhooks (workspace ADR 0005): declared in
// @baseworks/customers/webhooks and told to webhooks-service, as this service,
// in the background. A realm without webhooks-service leaves it unset.
const webhooksUrl = process.env['WEBHOOKS_SERVICE_URL']
if (webhooksUrl) {
  keepRegistering(CUSTOMERS_WEBHOOKS, {
    baseUrl: webhooksUrl,
    token: async () => {
      const t = await org.ownToken()
      if (!t) throw new Error('customers-service has no service identity')
      return t
    },
  })
}

const port = Number(env.var('PORT') ?? 3000)
serve({ fetch: root.fetch, port }, () => {
  console.log(`customers-service listening on :${port}  (org PDP: ${orgBaseUrl})`)
})
