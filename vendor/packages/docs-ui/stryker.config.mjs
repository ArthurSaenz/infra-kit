import { defineStrykerConfig } from '@wl/vitest-config/stryker'

// The tested code is `deploy.ts` at the package root; the route tree is generated.
export default defineStrykerConfig(import.meta.dirname, {
  mutate: ['src/**/*.{ts,tsx}', 'deploy.ts', '!src/**/__tests__/**', '!src/routeTree.gen.ts'],
})
