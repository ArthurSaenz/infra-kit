import path from 'node:path'
import process from 'node:process'

import { MARKETPLACE_NAME, PLUGIN_KEY } from 'src/integrations/claude'
import { fetchLatestVersion } from 'src/integrations/npm-registry'
import { fallbackUpdateCommand, formatUpdateCommand } from 'src/lib/install-manager'
import {
  MARKETPLACE_ADD_COMMAND,
  PLUGIN_INSTALL_COMMAND,
  PLUGIN_UPDATE_COMMAND,
  ensurePluginPointer,
  inspectLegacyMcpRegistration,
  installPluginForProject,
  resolvePluginInstall,
} from 'src/lib/plugin-pointer'
import type { McpRegistration, PluginInstallOutcome, PluginPointerResult } from 'src/lib/plugin-pointer'
import { MCP_FILE_NAME, SERVERS_KEY } from 'src/lib/plugin-pointer/mcp-registration'
import { trackedWrites } from 'src/lib/tracked-writes'
import { pluginStepWithheld, readUpdateCache } from 'src/lib/update-check'

import packageJson from '../../../../../package.json' with { type: 'json' }
import { withheldWriteEntry } from '../init-report'
import type { InitEntry, InitStepRecorder } from '../init-report'

/** One line per pointer outcome. `unparseable` already warned from inside the lib, so it says nothing here. */
const pointerEntry = (root: string, result: PluginPointerResult): InitEntry => {
  const relative = path.relative(root, result.path)

  if (result.status === 'withheld') return withheldWriteEntry('plugin-pointer', root, relative, result.added)

  if (result.status === 'created') {
    return {
      step: 'plugin-pointer',
      outcome: 'written',
      message: `  created   ${relative} (Claude Code plugin pointer)`,
      level: 'info',
    }
  }

  if (result.status === 'added') {
    return {
      step: 'plugin-pointer',
      outcome: 'written',
      message: `  updated   ${relative} — added ${result.added.join(', ')}`,
      level: 'info',
    }
  }

  return {
    step: 'plugin-pointer',
    outcome: result.status === 'unchanged' ? 'unchanged' : 'warned',
    message: `${relative} — ${result.status}`,
    level: 'silent',
  }
}

/**
 * One line per `.mcp.json` verdict — a READ, never a write. The plugin is skills-only and the skills
 * drive the CLI over Bash, so `setup` registers no server; it reports what the repo's own file says.
 *
 * `stale` is `unchanged` at `info`, not `warned`: the leftover key spawns the retired `mcp` stub, which
 * exits at once, so the session shows one failed MCP row — a pending repo chore with no deadline: the
 * line names it and says what to delete. `wrong-key`
 * is the same chore under another key, at `info` too, naming the key. `absent` / `missing-file` are
 * the steady state and say so, so a reader who knew the old "created .mcp.json" line learns the entry
 * is not wanted any more. `unparseable` is the one fault and WARNS with the fix: the lib no longer
 * logs, so this is the only place it is audible.
 */
const mcpEntry = (root: string, registration: McpRegistration): InitEntry => {
  const relative = MCP_FILE_NAME

  if (registration.kind === 'stale' || registration.kind === 'wrong-key') {
    const key = registration.kind === 'stale' ? MARKETPLACE_NAME : registration.key

    return {
      step: 'mcp-server',
      outcome: 'unchanged',
      message: `  ${relative} still registers the infra-kit MCP server under "${key}" — the plugin no longer serves one, so this entry only spawns a failed server row. Delete the "${key}" entry from ${relative} by hand in a PR, keeping its siblings`,
      level: 'info',
    }
  }

  if (registration.kind === 'unparseable') {
    return {
      step: 'mcp-server',
      outcome: 'warned',
      message: `Could not read ${SERVERS_KEY} from ${path.join(root, MCP_FILE_NAME)} — fix the JSON and re-run: infra-kit setup --skip-tools`,
      level: 'warn',
    }
  }

  const carries = registration.kind === 'absent' ? `${relative} carries no "${MARKETPLACE_NAME}" key` : `no ${relative}`

  return {
    step: 'mcp-server',
    outcome: 'unchanged',
    message: `  infra-kit MCP server: none wanted — the plugin is skills-only (${carries})`,
    level: 'info',
  }
}

/**
 * Announce the one state where the two gates disagree: a git root resolved, but no
 * `infra-kit.json` at it.
 *
 * This is the ONLY protection that exists there. `initCore` takes no arguments, and `setup`'s three
 * flags all narrow the DEPENDENCY half, so there is nothing here that could offer an
 * "outside an infra-kit repo" confirmation, and it must not prompt because non-TTY runs skip
 * prompts silently — so a run whose cwd is inside a stranger's project would otherwise write
 * three tracked files, print its success line and exit 0, surfacing later as an unexplained diff.
 *
 * It names the ABSOLUTE root rather than "this repo" because the whole failure mode is a caller
 * who is somewhere other than they think. That is truthful only because `resolveGitRoot` rejects a
 * blank resolve: `''` would reach this branch and announce the wrong path while the writers below
 * targeted `process.cwd()`.
 */
export const gateDisagreementEntries = (gitRoot: string | null, guidanceRoot: string | null): InitEntry[] => {
  if (gitRoot === null || guidanceRoot !== null) return []

  return [
    {
      step: 'plugin-pointer',
      outcome: 'warned',
      message: `No infra-kit.json at ${gitRoot} — setting up Claude Code there anyway: writing .claude/settings.json and installing the ${PLUGIN_KEY} plugin for that project. If that is not the repo you meant to set up, revert that file and uninstall the plugin.`,
      level: 'warn',
    },
  ]
}

/** The two commands, in order, that a person runs by hand when `initCore` could not run them. */
const manualInstallEntries = (): InitEntry[] => {
  return [MARKETPLACE_ADD_COMMAND, PLUGIN_INSTALL_COMMAND].map((command) => {
    return { step: 'plugin-pointer', outcome: 'manual', message: command, level: 'info' }
  })
}

/**
 * The withheld update, as a WARN line naming the version the reader is behind, then — when the command
 * that closes the gap is known — that command as its own `manual` entry, the same shape as
 * {@link manualInstallEntries}: a note a human copies has to be the bare argv, not a sentence around it.
 *
 * The installer reports `skipped-cli-stale` only when the `cliIsStale` thunk it was handed returned
 * true, and that thunk reads `staleness.stale`; the non-stale arm exists for the type, not for a path.
 */
const cliStaleEntries = (staleness: CliStaleness): InitEntry[] => {
  const behind = staleness.stale
    ? `CLI ${packageJson.version} is behind ${staleness.latestVersion}, update it first with the command below`
    : `CLI ${packageJson.version} is behind the published version, update it first`

  const prose: InitEntry = {
    step: 'plugin-pointer',
    outcome: 'warned',
    message: `Claude Code plugin not updated — ${behind}. The plugin follows on the next update check after that.`,
    level: 'warn',
  }

  if (!staleness.stale) return [prose]

  return [
    prose,
    { step: 'plugin-pointer', outcome: 'manual', message: formatUpdateCommand(staleness.updateCommand), level: 'info' },
  ]
}

/**
 * One line per install outcome.
 *
 * `updated` is the steady state of a configured machine and still prints at INFO: unlike the old
 * "already installed" no-op it reports something that RAN — `claude plugin update` — and that line is
 * the only place a person learns `setup` is how a plugin bump reaches their machine. The failure
 * outcomes are WARN and carry the step, the tool's own first line, and the command to run instead —
 * a warning a reader cannot act on is noise.
 */
const installEntries = (outcome: PluginInstallOutcome, staleness: CliStaleness): InitEntry[] => {
  if (outcome.status === 'skipped-cli-stale') return cliStaleEntries(staleness)

  if (outcome.status === 'updated') {
    return [
      {
        step: 'plugin-pointer',
        outcome: 'unchanged',
        message: `Claude Code plugin ${PLUGIN_KEY} up to date (project scope)`,
        level: 'info',
      },
    ]
  }

  if (outcome.status === 'update-failed') {
    return [
      {
        step: 'plugin-pointer',
        outcome: 'warned',
        message: `Could not update the Claude Code plugin — ${outcome.error}. Run by hand: ${PLUGIN_UPDATE_COMMAND}`,
        level: 'warn',
      },
    ]
  }

  if (outcome.status === 'installed') {
    return [
      {
        step: 'plugin-pointer',
        outcome: 'written',
        message: `installed Claude Code plugin ${PLUGIN_KEY} (project scope)`,
        level: 'info',
      },
    ]
  }

  if (outcome.status === 'claude-missing') {
    return [
      {
        step: 'plugin-pointer',
        outcome: 'skipped',
        message: 'No `claude` on PATH, so the Claude Code plugin was not installed. Install Claude Code, then run:',
        level: 'info',
      },
      ...manualInstallEntries(),
    ]
  }

  const reason =
    outcome.status === 'unverified'
      ? 'the install reported success but Claude Code recorded no installation'
      : `the ${outcome.step} step failed: ${outcome.error}`

  return [
    {
      step: 'plugin-pointer',
      outcome: 'warned',
      message: `Could not install the Claude Code plugin — ${reason}. Run by hand: ${PLUGIN_INSTALL_COMMAND}`,
      level: 'warn',
    },
  ]
}

/** What `resolveCliStaleness` found: a newer CLI this machine has not installed, or nothing to withhold for. */
type CliStaleness = { stale: false } | { stale: true; latestVersion: string; updateCommand: string[] }

const NOT_STALE: CliStaleness = { stale: false }

/**
 * Is a newer CLI published than the one running `setup`? The same predicate the update worker applies
 * before its own plugin step (`pluginStepWithheld`), read from the same cache — so `setup` cannot run
 * the plugin ahead of the CLI on a machine the worker refuses to.
 *
 * The cache read lives HERE, in `commands/`, and not in `install-plugin.ts`: `lib/update-check` already
 * imports `lib/plugin-pointer` (`update-plugin.ts` → `install-state`), so the reverse import would be
 * a cycle. No cache means an opt-out machine (`OPT_OUT_ENV_VARS` — the worker never runs there, so it
 * never writes one), and `setup` is interactive: one bounded registry fetch is affordable. A fetch that
 * fails is unknowable, exactly like the worker's `fetch-failed`, and withholds nothing.
 *
 * @example
 * await resolveCliStaleness() // => { stale: true, latestVersion: '0.8.0', updateCommand: ['npm', …] }
 */
const resolveCliStaleness = async (): Promise<CliStaleness> => {
  const cache = readUpdateCache()
  const latestVersion = cache === null ? await fetchLatestVersion(process.env) : cache.latestVersion

  if (latestVersion === null || !pluginStepWithheld(latestVersion, packageJson.version)) return NOT_STALE

  // The worker's verdict when it has one (`cannot-self-spawn` records the manager-specific command);
  // otherwise the same guess it records for an unrecognised location.
  return { stale: true, latestVersion, updateCommand: cache?.updateCommand ?? fallbackUpdateCommand(latestVersion) }
}

/**
 * The plugin under `setup --unattended`: never installed or updated from here. A project-scope install
 * edits the tracked `.claude/settings.json`, and the update worker that started this run has already
 * run `claude plugin update` in every recorded project.
 */
const unattendedInstallEntries = (root: string, installed: boolean): InitEntry[] => {
  if (installed) {
    return [
      {
        step: 'plugin-pointer',
        outcome: 'skipped',
        message: `Claude Code plugin ${PLUGIN_KEY} is installed; the update worker keeps it current`,
        level: 'debug',
      },
    ]
  }

  return [withheldWriteEntry('plugin-pointer', root, '.claude/settings.json', [`the ${PLUGIN_KEY} plugin installed`])]
}

/**
 * Point this repo's Claude Code at the infra-kit plugin marketplace, INSTALL (or update) the plugin
 * so a teammate's whole setup is one command, then report what the repo's own `.mcp.json` says about
 * the retired MCP server (a leftover key is a chore to delete, never a write).
 *
 * The pointer write and the install are driven from ONE root — `resolveGitRoot`'s, no longer the
 * guidance sync's — so the pointer keys and what `--scope project` records name a single project,
 * and the `.mcp.json` read answers about that same project. That binding is the contract here; which
 * predicate produced the root is not.
 *
 * There is deliberately NO opt-out flag. The install is idempotent (an already-installed plugin runs
 * only the idempotent `plugin update`) and best-effort (every failure is a logged outcome, never a
 * thrown error), so a switch would only buy a way to end up with the pointer keys pointing at a
 * plugin nobody has.
 */
export const syncPluginPointer = async (root: string | null, record: InitStepRecorder): Promise<void> => {
  if (root === null) {
    // Silent: `resolveGitRootForWrites` has already printed the four-step skip.
    record({
      step: 'plugin-pointer',
      outcome: 'skipped',
      message: 'Claude Code plugin steps skipped — no git root safe to write into',
      level: 'silent',
    })

    return
  }

  try {
    // Recorded one at a time rather than returned as an array: the pointer library logs its own
    // refusals, and a batched return would print `initCore`'s lines after the libraries' — reordering
    // output that a partial failure makes visible.
    record(
      pointerEntry(
        root,
        ensurePluginPointer(path.join(root, '.claude', 'settings.json'), { write: !trackedWrites.withheld }),
      ),
    )

    // Resolved ahead of the (synchronous) installer, and only when there is an update to withhold: a
    // fresh install has nothing to gate, and an opt-out machine without the plugin must not pay a
    // registry fetch for a question nobody asked.
    const installed = resolvePluginInstall({ projectPath: root }).kind === 'installed'

    if (trackedWrites.withheld) {
      record(...unattendedInstallEntries(root, installed), mcpEntry(root, inspectLegacyMcpRegistration(root)))

      return
    }

    const staleness = installed ? await resolveCliStaleness() : NOT_STALE

    record(
      ...installEntries(
        installPluginForProject({
          projectRoot: root,
          cliIsStale: () => {
            return staleness.stale
          },
        }),
        staleness,
      ),
    )

    // AFTER the install so the report reads in cause order: the skills are what an agent uses now,
    // and the `.mcp.json` read is about a leftover the skills no longer need. It writes nothing in
    // any branch — the retired writer used to re-add the key here, which on a repo that had
    // deliberately deleted it meant a dirty tracked file (archived plan §4 PM-9).
    record(mcpEntry(root, inspectLegacyMcpRegistration(root)))
  } catch (err) {
    // Best-effort — neither an unwritable `.claude/settings.json`, a hand-broken
    // `~/.claude/plugins/installed_plugins.json`, nor a `claude` binary that throws on spawn may turn
    // a machine-setup command red. But WARN, not debug: `initCore` goes on to print its success line and
    // exit 0, so at `debug` a read-only settings file or a `.mcp.json` that is a directory failed with
    // no output at all. The error text carries the offending path; the root says which project.
    const message = err instanceof Error ? err.message : String(err)

    record({
      step: 'plugin-pointer',
      outcome: 'warned',
      message: `Could not finish the Claude Code plugin step for ${root} (${message}). Run by hand: ${PLUGIN_INSTALL_COMMAND}`,
      level: 'warn',
    })
  }
}
