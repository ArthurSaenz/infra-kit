// The caller's build generates the tree (src/engine/vite-config.ts); the committed
// src/routeTree.gen.ts only serves the engine's own tsc (tsconfig.json paths).
import { routeTree } from '#docs-route-tree'
import { NotFound } from '@/components/not-found'
import { baseOptions } from '@/lib/layout-shared'
import { appName } from '@/lib/shared'
import { createRouter as createTanStackRouter } from '@tanstack/react-router'

export function getRouter() {
  return createTanStackRouter({
    routeTree,
    defaultPreload: 'intent',
    scrollRestoration: true,
    defaultNotFoundComponent: () => {
      return <NotFound baseOptions={baseOptions(appName)} />
    },
  })
}
