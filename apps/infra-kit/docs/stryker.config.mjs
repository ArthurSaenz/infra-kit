import { defineStrykerConfig } from '@wl/vitest-config/stryker'

// The route tree is generated.
export default defineStrykerConfig(import.meta.dirname, {
  mutate: ['src/**/*.{ts,tsx}', '!src/**/__tests__/**', '!src/routeTree.gen.ts'],
})
