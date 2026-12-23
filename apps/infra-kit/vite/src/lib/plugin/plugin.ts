import type { InfraKitDevOptions } from '@slip-stream-kit/config/vite'
import { infraKitDev } from '@slip-stream-kit/config/vite'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import type { Plugin, ViteDevServer } from 'vite'

import { createAtlasForward } from '../atlas-forward/atlas-forward'
import type { RestartableServer } from '../dev-context/dev-context'
import { resolveRestartSignature, watchDevContext } from '../dev-context/dev-context'
import { mirrorOnIpv6Loopback } from '../ipv6-loopback/ipv6-loopback'
import type { LoopbackGuardMode } from '../loopback-guard/loopback-guard'
import { createLoopbackGuard } from '../loopback-guard/loopback-guard'
import type { ResolvedDevServer } from '../server-config/server-config'
import { hasPinnedPortConflict, mergeServerConfig } from '../server-config/server-config'

/**
 * Everything `infraKitDev()` accepts, minus `command` and `applyDevEnv` — the plugin knows vite's command and
 * mode without being told (see {@link infraKit}), and accepting them would only let a consumer contradict it.
 */
export interface InfraKitPluginOptions extends Omit<InfraKitDevOptions, 'command' | 'applyDevEnv'> {
  /**
   * Re-resolve the proxy and restart the dev server when the `.infra-kit/dev-context` fragments change,
   * so a backend started AFTER the frontend flips its route from `cloud` to `local` on its own. Default
   * `true`. Set `false` to freeze the proxy at whatever it resolved to when vite booted.
   */
  restartOnDevContextChange?: boolean
}

/** Adapt a real vite dev server to the narrow surface {@link watchDevContext} drives. */
const asRestartable = (server: ViteDevServer): RestartableServer => {
  return {
    watcher: {
      add: (target) => {
        server.watcher.add(target)
      },
      on: (event, listener) => {
        server.watcher.on(event, (file: string) => {
          listener(file)
        })
      },
    },
    restart: async () => {
      await server.restart()
    },
    warn: (message) => {
      server.config.logger.warn(message)
    },
  }
}

const readPackageName = (cwd: string): string | null => {
  try {
    const { name } = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf-8')) as { name?: unknown }

    return typeof name === 'string' && name !== '' ? name : null
  } catch {
    return null
  }
}

/**
 * How to treat a page opened on the raw loopback address. The runner's alias wins when it handed one over;
 * no `strictPort` means nothing placed this UI, i.e. a bare `vite` outside `infra-kit dev`. A runner that
 * placed the UI without an alias leaves loopback as the only address, so it gets no guard.
 */
const resolveGuardMode = (resolved: ResolvedDevServer): LoopbackGuardMode | null => {
  const alias = (resolved.ws ?? resolved.hmr)?.host

  if (alias) return { kind: 'redirect', alias }
  if (resolved.strictPort !== true) return { kind: 'explain' }

  return null
}

const installLoopbackGuard = (server: ViteDevServer, mode: LoopbackGuardMode): void => {
  server.middlewares.use(createLoopbackGuard(mode))

  const { logger } = server.config
  const printUrls = server.printUrls.bind(server)

  server.printUrls = () => {
    printUrls()

    if (mode.kind === 'redirect') {
      logger.info(`  ➜  Alias:   https://${mode.alias}/ — open this one; loopback page loads redirect here`)
    } else {
      logger.warn(
        '[infra-kit] this dev server was started outside `infra-kit dev`: no portless alias, so the proxy, ' +
          'cookies and HMR differ from the real setup. Run `ik dev <app>` from the repo root instead.',
      )
    }
  }
}

/**
 * The infra-kit vite plugin: a per-worktree dev port (or the one `infra-kit dev` assigned this UI),
 * HMR pointed at the portless HTTPS alias, and the `dev.proxy` map from the package's
 * `infra-kit.config.ts` — resolved live, and re-resolved whenever the local dev set changes.
 *
 * `apply: 'serve'` is load-bearing, not tidiness. Vite filters plugins by `apply` BEFORE it runs their
 * `config` hooks, so on `build` this plugin does not exist at all. The helper it wraps had to be told
 * (`infraKitDev({ command })`) and would otherwise fail-fast on a cloud route with no sourced env — a
 * failure whose only cause was a consumer forgetting to thread an argument. That class of bug is gone.
 *
 * @example
 * // vite.config.ts
 * import { infraKit } from '@slip-stream-kit/vite'
 * import { defineConfig } from 'vite'
 *
 * export default defineConfig({ plugins: [infraKit()] })
 */
export const infraKit = (options: InfraKitPluginOptions = {}): Plugin => {
  const cwd = options.cwd ?? process.cwd()

  let signature = ''
  let pinnedPortConflict = false
  let guardMode: LoopbackGuardMode | null = null
  let emittedProxyKeys: ReadonlySet<string> = new Set()
  let dispose: () => void = () => {}

  return {
    name: 'infra-kit',
    apply: 'serve',

    // Vitest runs `serve` config hooks too, under mode `test`; its env is the one the tests were given.
    config: async (userConfig, { mode }) => {
      const resolved = await infraKitDev({ ...options, cwd, command: 'serve', applyDevEnv: mode !== 'test' })

      signature = await resolveRestartSignature(cwd, resolved.proxy)
      pinnedPortConflict = hasPinnedPortConflict(resolved, userConfig.server)
      guardMode = mode === 'test' ? null : resolveGuardMode(resolved)

      const server = mergeServerConfig(resolved, userConfig.server)

      emittedProxyKeys = new Set(Object.keys(server.proxy ?? {}))

      return { server }
    },

    configureServer: (server) => {
      // First, so neither a `/` proxy key nor the loopback guard can shadow `/__atlas`; and unconditional,
      // because the page is wanted in middleware mode and outside `infra-kit dev` alike.
      server.middlewares.use(
        createAtlasForward({
          site: readPackageName(cwd),
          proxy: () => {
            return server.config.server.proxy
          },
          emittedKeys: () => {
            return emittedProxyKeys
          },
        }),
      )

      if (pinnedPortConflict) {
        server.config.logger.warn(
          '[infra-kit] server.port is pinned in this vite config, but `infra-kit dev` assigned this UI a ' +
            'different port and registered its portless alias against THAT one. The pin wins — and the ' +
            'hero URL will 502. Remove server.port to let the runner place it.',
        )
      }

      // No `httpServer` is middleware mode (Storybook's vite builder): someone else owns the address.
      if (server.httpServer && guardMode) {
        installLoopbackGuard(server, guardMode)
      }

      if (server.httpServer) {
        const { logger } = server.config

        void mirrorOnIpv6Loopback(server.httpServer, {
          // Only a taken port is worth a warning; a host without IPv6 (EADDRNOTAVAIL/EAFNOSUPPORT) would
          // otherwise warn on every start and restart.
          onBindError: (err) => {
            if (err.code !== 'EADDRINUSE') return

            logger.warn(
              '[infra-kit] [::1] is taken on the dev-server port, so portless’s IPv6 fallback reaches that ' +
                'process instead — the alias may 502 under heavy parallel load (e.g. e2e workers).',
            )
          },
          onError: (err) => {
            logger.warn(`[infra-kit] [::1] dev-server listener: ${err.code ?? err.message}`)
          },
        })
      }

      if (options.restartOnDevContextChange === false) return

      dispose = watchDevContext({ server: asRestartable(server), cwd, options, current: signature }).dispose
    },

    // The dev server calls this on close (including on the restart the watcher itself triggers), so the
    // pending debounce of a server that is going away never fires against the one replacing it.
    buildEnd: () => {
      dispose()
      dispose = () => {}
    },
  }
}
