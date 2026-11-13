import { defineConfig } from 'tsup'

export default defineConfig({
  entry: {
    client: 'src/client.ts',
    events: 'src/events.ts',
    projections: 'src/projections.ts',
    cli: 'src/cli.ts',
    graphql: 'src/graphql.ts',
    webhooks: 'src/webhooks.ts',
    mcp: 'src/mcp.ts',
  },
  format: ['esm'],
  dts: true,
  clean: true,
  external: ['@baseworks/cli', '@baseworks/foldbase', '@baseworks/webhooks', 'zod', 'commander', '@baseworks/mcp'],
})
