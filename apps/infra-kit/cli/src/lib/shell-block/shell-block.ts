import { removeManagedBlock } from 'src/lib/managed-block'

export const MARKER_START = '# -- infra-kit:begin --'
export const MARKER_END = '# -- infra-kit:end --'

const LEGACY_PAIRED: [start: string, end: string][] = [['# region infra-kit', '# endregion infra-kit']]
const LEGACY_SINGLE = '# infra-kit shell functions'

const matchesBlockLine = (line: string): boolean => {
  return (
    line.startsWith('#') ||
    line.startsWith('alias ') ||
    line.startsWith('env-load') ||
    line.startsWith('env-clear') ||
    line.startsWith('env-status') ||
    line.startsWith('if ') ||
    line.startsWith('  export INFRA_KIT_SESSION') ||
    line.startsWith('fi')
  )
}

export const removeExistingBlock = (content: string): string => {
  // 1. Current markers
  const result = removeManagedBlock(content, MARKER_START, MARKER_END)

  if (result !== null) return result

  // 2. Legacy paired markers (# region / # endregion)
  for (const [start, end] of LEGACY_PAIRED) {
    const legacyResult = removeManagedBlock(content, start, end)

    if (legacyResult !== null) return legacyResult
  }

  // 3. Oldest format: single marker + heuristic scan
  const legacyIdx = content.indexOf(LEGACY_SINGLE)

  if (legacyIdx === -1) return content

  // eslint-disable-next-line sonarjs/super-linear-regex -- the input is a local file the user owns, not untrusted text
  const before = content.slice(0, legacyIdx).replace(/\n+$/, '')
  const afterLines = content.slice(legacyIdx).split('\n')

  let i = 0

  while (i < afterLines.length && matchesBlockLine(afterLines[i]!)) {
    i++
  }

  const remaining = afterLines.slice(i).join('\n')

  return before + (remaining ? `\n${remaining}` : '')
}

/**
 * `infra-kit` / `ik` as shell functions: once the bare-invocation menu exits, source whatever session
 * file an `env-load` / `env-clear` picked in it wrote, because a child process cannot change this shell.
 * With arguments they are the plain binaries — stdout, exit code and argv untouched.
 */
// - `function name {`, not `name() {`: a leftover user `alias ik=…` would be expanded in the second form,
//   and zsh then refuses the definition and skips the rest of ~/.zshrc.
// - No `_`-prefixed helper function: Claude Code's shell snapshot drops such names, which would leave its
//   Bash tool an `ik` that calls nothing.
// - `_ik_`-prefixed locals: the sourced file assigns Doppler names, and a same-named local swallows one.
// - The clear file goes first: `env-clear` deletes the load file, so a load file still there is the later write.
const buildMenuFunctionLines = (): string[] => {
  return [
    'function infra-kit {',
    '  if (( $# )); then command infra-kit "$@"; return; fi',
    // eslint-disable-next-line no-template-curly-in-string -- a literal `${…}` for the shell or YAML, not a JS template
    '  local _ik_dir="${XDG_CACHE_HOME:-$HOME/.cache}/infra-kit/${INFRA_KIT_SESSION:-no-session}" _ik_code _ik_file _ik_applied=',
    '  local _ik_mark="$_ik_dir/.menu-start.$$"',
    '  [[ -d "$_ik_dir" ]] && : >| "$_ik_mark"',
    '  command infra-kit; _ik_code=$?',
    '  for _ik_file in "$_ik_dir/env-clear.sh" "$_ik_dir/env-load.sh"; do',
    '    [[ -r "$_ik_file" ]] || continue',
    '    [[ ! -e "$_ik_mark" || "$_ik_file" -nt "$_ik_mark" ]] || continue',
    '    source "$_ik_file"; _ik_applied=1',
    '  done',
    '  command rm -f "$_ik_mark"',
    '  [[ -z "$_ik_applied" ]] || command infra-kit env-status',
    '  return $_ik_code',
    '}',
    'function ik { infra-kit "$@"; }',
  ]
}

/**
 * The inner shell-function lines (no markers). Composed into the full marked
 * block by {@link buildShellBlock} and fed to `upsertManagedBlock` by `initCore`.
 */
export const buildShellBody = (): string => {
  const runCmd = 'pnpm exec infra-kit'

  return [
    // eslint-disable-next-line no-template-curly-in-string -- a literal `${…}` for the shell or YAML, not a JS template
    'if [[ -z "${INFRA_KIT_SESSION}" ]]; then',
    '  export INFRA_KIT_SESSION=$(head -c 4 /dev/urandom | xxd -p)',
    'fi',
    `env-load() { local f; f=$(${runCmd} env-load "$@") || return; source "$f"; ${runCmd} env-status; }`,
    `env-clear() { local f; f=$(${runCmd} env-clear "$@") || return; source "$f"; ${runCmd} env-status; }`,
    `env-status() { ${runCmd} env-status; }`,
    ...buildMenuFunctionLines(),
    // No `alias ik=…` here: a global install provides real `infra-kit` and `ik` bins, and an alias
    // would SHADOW the global `ik`, forcing the project-local `pnpm exec` even when a global CLI exists.
    // The functions above do not: `command` reaches the global bin.
    // (`matchesBlockLine` still lists `alias ` so re-running `initCore` strips the stale alias from old configs.)
  ].join('\n')
}

/**
 * The full marker-delimited shell block (`MARKER_START … MARKER_END`). Kept as
 * a single composed string so `doctor`'s exact-match freshness check stays valid.
 */
export const buildShellBlock = (): string => {
  return `${MARKER_START}\n${buildShellBody()}\n${MARKER_END}`
}

/**
 * The inner lines of the `~/.zshenv` block (no markers): source this terminal's session `env-load.sh`
 * — or, once cleared, its `env-clear.sh` — into every zsh that inherited `INFRA_KIT_SESSION`, so a
 * long-lived process spawned before the load (Claude Code's Bash tool, a tmux server, an editor)
 * still sees it. Every line is load-bearing; see docs/session-zshenv-plan.md §1.2 for why each one.
 */
export const buildZshenvBody = (): string => {
  return [
    "# Inherit this terminal's infra-kit session env into every zsh it spawns, interactive or not.",
    '# A fresh terminal has no session yet (it is minted in .zshrc, after this file) and skips.',
    '# Only the canonical 8-hex id .zshrc mints is honoured. Load wins a tie with clear.',
    '# A load applies only at or under a directory its env-load.root names (no file: anywhere).',
    '# Prints nothing of its own.',
    // eslint-disable-next-line no-template-curly-in-string -- a literal `${…}` for the shell or YAML, not a JS template
    'if [[ -n "${INFRA_KIT_SESSION:-}" ]]; then',
    '  () {',
    '    emulate -L zsh -o extendedglob',
    // eslint-disable-next-line no-template-curly-in-string -- a literal `${…}` for the shell or YAML, not a JS template
    '    [[ "${INFRA_KIT_SESSION:-}" == [0-9a-f](#c8) ]] || return',
    // eslint-disable-next-line no-template-curly-in-string -- a literal `${…}` for the shell or YAML, not a JS template
    '    local _ik_dir="${XDG_CACHE_HOME:-$HOME/.cache}/infra-kit/$INFRA_KIT_SESSION"',
    '    local _ik_load="$_ik_dir/env-load.sh" _ik_clear="$_ik_dir/env-clear.sh"',
    '    if [[ -r "$_ik_load" && ! "$_ik_clear" -nt "$_ik_load" ]]; then',
    // eslint-disable-next-line no-template-curly-in-string -- a literal `${…}` for the shell or YAML, not a JS template
    '      local _ik_roots="$_ik_dir/env-load.root" _ik_pwd=${PWD:A} _ik_root',
    '      if [[ -r "$_ik_roots" ]]; then',
    // eslint-disable-next-line no-template-curly-in-string -- a literal `${…}` for the shell or YAML, not a JS template
    '        for _ik_root in "${(@f)$(<$_ik_roots)}"; do',
    '          [[ -n "$_ik_root" && ( "$_ik_pwd" == "$_ik_root" || "$_ik_pwd" == "$_ik_root"/* ) ]] && break',
    '          _ik_root=',
    '        done',
    '        [[ -n "$_ik_root" ]] || return',
    '      fi',
    '      source "$_ik_load"',
    '    elif [[ -r "$_ik_clear" ]]; then',
    '      source "$_ik_clear"',
    '    fi',
    '  }',
    'fi',
  ].join('\n')
}

/**
 * The full marker-delimited `.zshenv` block. Same shape as {@link buildShellBlock} so `doctor`'s
 * exact-match freshness check works on both files.
 */
export const buildZshenvBlock = (): string => {
  return `${MARKER_START}\n${buildZshenvBody()}\n${MARKER_END}`
}
