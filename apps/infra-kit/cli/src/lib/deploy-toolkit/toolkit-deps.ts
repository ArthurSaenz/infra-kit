import type { bundleWebFunction } from './web-function-bundle'

type Env = Record<string, string | undefined>

/** The side effects, injectable so a test can record every command instead of running it. */
export interface ToolkitDeps {
  run: (command: string, args: string[], options: { cwd: string; env: Env }) => Promise<void>
  capture: (command: string, args: string[], options: { cwd: string; env: Env }) => Promise<string>
  sleep: (ms: number) => Promise<void>
  random: () => number
  log: (line: string) => void
  /** The Web Function bundler; default the real esbuild one. */
  bundle?: typeof bundleWebFunction
}
