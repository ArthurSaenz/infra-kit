import assert from 'node:assert/strict'
import { afterAll, it as test } from 'vitest'

import { cleanupHarness, copyLauncher, fakeBinDir, parseDeny, runLauncher } from '../../__tests__/helpers/hook-harness'
import { parseEvent } from '../../event'
import type { Verdict } from '../../verdict'
import { renderClosed } from '../../verdict'
import { PACKAGE_RUNNERS, run } from '../bash-deploy'

// Tables and `reason` checks are those of the legacy `block-deploy.test.mjs`, run in-process against
// the lane; the subprocess path is verdict-parity.test.ts. `reason` is exposed because a verdict alone
// cannot see message regressions: a branch that only produces a MORE SPECIFIC message than the
// catch-all below it looks dead to a boolean assertion.
const verdictOf = (text: string): Verdict => {
  return run(parseEvent(text), { lane: 'bash-deploy', projectDir: null }) as Verdict
}

/** What the harness would see after the launcher translated the protocol line. */
const stdoutOf = (text: string): string => {
  const verdict = verdictOf(text)

  return verdict.kind === 'deny'
    ? JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: verdict.reason } })
    : ''
}

const decision = (command: string | null): { denied: boolean; status: number; reason: string } => {
  const verdict = verdictOf(
    command === null ? '{bad json' : JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
  )

  return {
    denied: verdict.kind === 'deny',
    status: renderClosed('bash-deploy', verdict).exitCode,
    reason: verdict.kind === 'deny' ? verdict.reason : '',
  }
}

afterAll(() => {
  cleanupHarness()
})

const HOST = 'https://api.github.com'
const PATH = 'repos/o/r/actions/workflows/w.yml/dispatches'

const BLOCKED: [string, string][] = [
  ['gh api dispatches (space boundary)', 'gh api repos/o/r/actions/workflows/w.yml/dispatches -f ref=main'],
  ['gh api dispatches (query boundary)', 'gh api repos/o/r/actions/workflows/w.yml/dispatches?ref=main'],
  ['gh run rerun', 'gh run rerun 123'],
  ['env-prefixed gh api', 'GH_TOKEN=x gh api repos/o/r/actions/workflows/w.yml/dispatches -f x=1'],
  ['sudo-prefixed', 'sudo gh run rerun 1'],
  ['compound &&', 'echo hi && gh run rerun 1'],
  ['compound ;', 'true; gh run rerun 5'],
  ['curl to dispatches', 'curl -X POST https://api.github.com/repos/o/r/actions/workflows/w.yml/dispatches'],
  ['wget to dispatches', 'wget https://api.github.com/repos/o/r/actions/workflows/w.yml/dispatches'],
  ['ik release deliver', 'pnpm exec ik release deliver'],
  ['pnpm dx-release-deliver', 'pnpm dx-release-deliver'],
  ['ik release-deliver token', 'ik release-deliver'],
  ['node ... deliver', 'node ./bin release deliver'],
  ['mixed case', 'GH RUN RERUN 1'],
  ['tab-separated', 'gh\trun\trerun 1'],

  // RE_DISPATCH's boundary class carries quotes, so the closing `"` terminates the path.
  ['quoted URL', `gh api "${HOST}/${PATH}" -f x=1`],
  ['single-quoted URL', `gh api '${HOST}/${PATH}' -f x=1`],

  // --- shell wrappers: argv positions stop describing what runs, so phrases are matched raw ---
  ['bash -c gh run rerun', 'bash -c "gh run rerun 123"'],
  ['sh -c gh run rerun', "sh -c 'gh run rerun 123'"],
  ['zsh -c', 'zsh -c "gh run rerun 1"'],
  ['/bin/bash -c', '/bin/bash -c "gh run rerun 1"'],
  ['compound inside the payload', 'bash -c "gh run rerun 1 && pnpm build"'],
  ['nested wrapper with escaped quotes', 'bash -c "bash -c \\"gh run rerun 1\\""'],
  // Caught by checkHttp on the segment, not by the wrapper machinery — the `assembly:` rows below
  // are the real wrapper-path test.
  ['wrapped curl to dispatches (caught segment-wise)', `bash -c "curl -X POST ${HOST}/${PATH}"`],
  ['wrapped curl, single-quoted URL (caught segment-wise)', `bash -c "curl '${HOST}/${PATH}'"`],
  ['wrapped gh api dispatches', `bash -c "gh api ${PATH} -f a=1"`],
  ['wrapped dx-release-deliver', 'bash -c "pnpm dx-release-deliver"'],
  ['wrapped ik release deliver', 'bash -c "ik release deliver"'],

  // The only rows that fail if basename() stops stripping quotes.
  ['quoted wrapper token', '"bash" -c "gh run rerun 1"'],
  ['quoted prefix token', '"sudo" gh run rerun 1'],

  // --- assembled endpoint: the split puts host and path in different segments ---
  ['assembly: host in a variable', `bash -c 'H=${HOST}; curl "$H/${PATH}"'`],
  [
    'assembly: host + prefix in a variable',
    `bash -c 'H=${HOST}/repos/o/r; curl "$H/actions/workflows/w.yml/dispatches"'`,
  ],
  [
    'assembly: path in a variable (pins `;` in the boundary class — allows without it)',
    `bash -c 'P=/${PATH}; curl "${HOST}$P"'`,
  ],

  // --- any-token gate: a value-taking prefix leaves its value at argv[0], disarming a head gate ---
  ['timeout + wrapper', 'timeout 60 bash -c "gh run rerun 1"'],
  ['env -i + wrapper', 'env -i bash -c "gh run rerun 1"'],
  ['nice -n + wrapper', 'nice -n 10 bash -c "gh run rerun 1"'],
  ['stdbuf + wrapper', 'stdbuf -oL bash -c "gh run rerun 1"'],
  ['xargs -I + wrapper', 'xargs -I{} bash -c "gh run rerun 1"'],
  ['timeout + sh -c deliver', 'timeout 60 sh -c "pnpm dx-release-deliver"'],

  // --- paths: argv[0] is a path, so an exact-name match misses ---
  ['absolute path to gh', '/opt/homebrew/bin/gh run rerun 1'],
  ['relative path to gh', './bin/gh run rerun 7'],
  ['absolute path to ik', '/usr/local/bin/ik release deliver'],
  ['absolute path to the deliver binary', '/usr/local/bin/dx-release-deliver'],
  ['bare dx-release-deliver as argv[0]', 'dx-release-deliver'],
  ['release-deliver as argv[0]', 'release-deliver'],

  // Wrapped AND path-qualified: RE_RAW_DELIVER_PREFIXED is the only check here, and its lookbehind
  // once included `/`, so the path separator let prod delivery through.
  ['wrapped absolute path to the deliver binary', 'bash -c "/usr/local/bin/dx-release-deliver"'],
  ['wrapped relative path to a deliver script', 'bash -c "./scripts/dx-release-deliver"'],
  ['sh -c with a path-qualified deliver', 'sh -c "/opt/bin/release-deliver"'],

  // --- prefix commands: stripped so the real command reaches argv[0] ---
  ['env gh', 'env gh run rerun 1'],
  ['/usr/bin/env gh', '/usr/bin/env gh run rerun 1'],
  ['env assign + gh api dispatches', `env GH_TOKEN=x gh api ${PATH} -f a=1`],
  ['command gh', 'command gh run rerun 1'],
  ['exec gh', 'exec gh run rerun 1'],
  ['eval gh', 'eval gh run rerun 1'],
  ['nohup gh', 'nohup gh run rerun 1'],
  ['xargs gh via pipe', 'echo x | xargs gh run rerun'],
  ['sudo + env + path', 'sudo env GH_TOKEN=x /opt/homebrew/bin/gh run rerun 1'],

  // --- one row per SHELL_WRAPPERS member beyond bash/sh/zsh ---
  // Each member is load-bearing alone: deleting `dash` from the set left the whole suite green.
  ['dash -c', 'dash -c "gh run rerun 1"'],
  ['ksh -c', 'ksh -c "gh run rerun 1"'],
  ['fish -c', 'fish -c "gh run rerun 1"'],
  ['csh -c', 'csh -c "gh run rerun 1"'],
  ['tcsh -c', 'tcsh -c "gh run rerun 1"'],

  // --- prefixes with NO wrapper present ---
  // The `+ wrapper` rows above cannot test the prefix: with the prefix deleted, the wrapper scan
  // still denies, so the row passes either way. `stdbuf` was covered only in that useless shape.
  ['doas, no wrapper', 'doas gh run rerun 1'],
  ['builtin, no wrapper', 'builtin gh run rerun 1'],
  ['stdbuf with a value flag, no wrapper', 'stdbuf -oL gh run rerun 1'],

  // --- every dispatch-switch head that routes to checkInfraKit ---
  // `pnpm exec infra-kit …` is headed by `pnpm`, so the `infra-kit` case — and GUARDED_TOOLS'
  // `infra-kit` entry — were never reached. A bare `deliver` needs the tool beside it, which is
  // exactly what these heads supply.
  ['bare infra-kit as argv[0]', 'infra-kit release deliver'],

  // GUARDED_TOOLS is read ONLY by the re-anchor, which runs when a value-taking prefix consumed
  // tokens and may have eaten the tool itself. `script --command "ik …"` above covers `ik`;
  // `infra-kit` reached that path untested, since every other row puts it at argv[0] or after `pnpm`.
  ['flock -c payload naming infra-kit', 'flock -c "infra-kit release deliver" /tmp/l'],
  ['npm head', 'npm release deliver'],
  ['npx head', 'npx release deliver'],
  ['pnpx head', 'pnpx release deliver'],
  ['yarn head', 'yarn release deliver'],
]

// The raw scan reads the WHOLE command, so a wrapper anywhere re-arms the phrase everywhere. These
// over-block, accepted: scoping the scan to the wrapper's segment fails OPEN instead.
const BLOCKED_ACCEPTED_FALSE_DENIES: [string, string][] = [
  ['phrase quoted inside a payload', `bash -c "echo 'gh run rerun'"`],
  ['wrapper in one segment, phrase in another', 'bash script.sh && grep "gh run rerun" f'],
  ['shell named as a noun + phrase elsewhere', 'ls /bin/bash && grep "gh run rerun" f'],
  ['unrelated path containing /dispatches', 'bash -c "cat /var/log/dispatches/x"'],
  // checkHttp is command-wide now too, so two independent searches that between them mention the
  // host and the path read as one assembled call. Contrived, and the fail-closed direction —
  // recorded here so it is not filed as a bug later. Either search ALONE still allows.
  ['two searches that together name host and path', 'rg api.github.com docs/ && rg "/dispatches" docs/'],
]

const ALLOWED: [string, string][] = [
  ['gh run list', 'gh run list'],
  ['gh run view', 'gh run view 1'],
  ['gh workflow view', 'gh workflow view w'],
  ['substring in grep arg', 'grep "gh run rerun" file.txt'],
  ['deploy-all is allowed', 'pnpm exec ik release deploy-all'],
  ['plain build', 'pnpm run build'],
  ['dispatches in a non-gh command', 'ls dispatches/'],

  // --- reads stay open inside a wrapper too ---
  ['wrapped gh run list', 'bash -c "gh run list"'],
  ['wrapped gh workflow view', 'bash -c "gh workflow view w"'],
  // These two pin the RE_RAW_GH_API && RE_DISPATCH conjunction. Dropping the AND is the most
  // likely implementation error, and it would deny a read CLAUDE.md explicitly blesses.
  ['wrapped gh api, non-dispatch', 'bash -c "gh api repos/o/r"'],
  ['wrapped gh api user', 'bash -c "gh api user"'],
  ['wrapped build', 'bash -c "pnpm run build"'],
  ['wrapped deploy-all', 'bash -c "pnpm exec ik release deploy-all"'],

  ['bash script.sh — the file is never read', 'bash script.sh'],
  ['sh -x script', 'sh -x scripts/notes.sh'],
  ['path to gh, read verb', '/opt/homebrew/bin/gh run list'],
  ['env assignment + test', 'env NODE_ENV=test pnpm test'],
  ['time + build', 'time pnpm run build'],
  ['ls the gh binary', 'ls /opt/homebrew/bin/gh'],
  ['assignment-only segment must not fail closed', 'FOO=bar && pnpm test'],
  ['which bash', 'which bash'],
  ['echo bash', 'echo bash'],
  ['shell as a filename, phrase in another segment', 'cat bash-notes.txt && grep "gh run rerun" f'],
  ['command -v', 'command -v pnpm'],
  ['dispatches without a leading slash + wrapper', 'rg dispatches . && bash x.sh'],
]

// One theory of "deliver" across all three call sites: a dx-/release- prefixed name counts
// anywhere, a bare `deliver` needs an infra-kit tool beside it. Without that, adding a wrapper
// could turn a denied execution into an allowed one.
const ALLOWED_DELIVER_BOUNDARY: [string, string][] = [
  ['bare scripts/deliver', 'scripts/deliver'],
  ['wrapped scripts/deliver', 'bash -c "scripts/deliver x"'],
  ['sh scripts/deliver', 'sh scripts/deliver'],
  ['deliver as English in a commit message', 'bash -c "git commit -m \\"feat: deliver emails\\""'],
  ['rg deliver + a wrapper elsewhere', 'rg deliver .omc/plans/ && bash scripts/x.sh'],
  ['which bash + rg deliver', 'which bash && rg deliver .'],
  ['quote-boundary coherence', 'git commit -m "pin bash " && rg deliver .'],
]

// A value-taking prefix with NO shell wrapper — the `+ wrapper` rows above only proved the wrapper
// path. Option flags are what bare arity misses (`script -q /dev/null gh ...` leaves `-q`).
const PREFIX_BYPASS: [string, string][] = [
  ['timeout', 'timeout 60 gh run rerun 123'],
  ['setsid', 'setsid gh run rerun 123'],
  ['flock', 'flock /tmp/l gh run rerun 123'],
  ['script', 'script -q /dev/null gh run rerun 123'],
  ['watch', 'watch gh run rerun 123'],
  ['timeout + rerun', 'timeout 60 gh run rerun 123'],
  ['timeout + ik deliver', 'timeout 60 ik release deliver'],
  ['nice with a value flag', 'nice -n 10 gh run rerun 1'],
  ['timeout with -k and a duration', 'timeout -k 5 60 gh run rerun 1'],
  ['flock with a bare flag', 'flock -n /tmp/l gh run rerun 1'],
  // sudo takes `-u <user>`, so without a spec its value lands at argv[0] just like timeout's.
  ['sudo with a detached user value', 'sudo -u root gh run rerun 1'],

  // Payload form: `-c` is not in flock's/script's valueOpts, so the option loop eats it and the
  // positional value swallows the payload's opening quote — leaving an ordinary word at argv[0].
  // Pins the re-anchor, which must search the original tokens rather than argv.
  ['flock -c payload', 'flock -c "gh run rerun 123" /tmp/l'],
  ['script -c payload', 'script -c "gh run rerun 1" /dev/null'],
  ['script --command payload', 'script --command "ik release deliver" /dev/null'],

  // checkGh read argv[1]/argv[2] raw while argv[0] used basename().
  ['quoted gh subcommand', 'gh "run" rerun 123'],
  ['quoted gh object', "gh run 'rerun' 123"],
]

// `ik-heavy -- <cmd>` and `ik heavy -- <cmd>` run <cmd> unchanged. Each head reaches the gh rules only
// through the prefix strip or checkHead's re-tokenise; without it a raw dispatch walks past.
const HEAVY_BLOCKED: [string, string][] = [
  ['wrapper bin + gh workflow run', 'ik-heavy -- gh workflow run deploy.yml'],
  ['wrapper bin + gh run rerun', 'ik-heavy -- gh run rerun 1'],
  ['wrapper bin + gh api dispatches', `ik-heavy -- gh api ${PATH} -f a=1`],
  ['ik heavy + gh workflow run', 'ik heavy -- gh workflow run deploy.yml'],
  ['ik heavy + gh api dispatches', `ik heavy -- gh api ${PATH} -f a=1`],
  ['infra-kit heavy + gh workflow run', 'infra-kit heavy -- gh workflow run deploy.yml'],
  ['infra-kit heavy + workflow by numeric id', 'infra-kit heavy -- gh workflow run 12345'],
  ['ik heavy, global option before the subcommand', 'ik --agent heavy -- gh run rerun 1'],
  ['ik heavy without the separator', 'ik heavy gh run rerun 1'],
  ['wrapper bin + sh -c payload', `ik-heavy -- sh -c 'gh workflow run deploy.yml'`],
  ['ik heavy + sh -c payload', `ik heavy -- sh -c 'gh workflow run deploy.yml'`],
  ['infra-kit heavy + sh -c payload', `infra-kit heavy -- sh -c 'gh workflow run deploy.yml'`],
  ['ik heavy + sh -c double-quoted payload', `ik heavy -- sh -c "gh workflow run deploy.yml"`],
  ['infra-kit heavy + bash -lc payload', `infra-kit heavy -- bash -lc 'gh run rerun 1'`],
  ['ik heavy + sh -c compound payload', `ik heavy -- sh -c 'pnpm build && gh workflow run deploy.yml'`],
  ['infra-kit heavy + sh -c compound payload', `infra-kit heavy -- sh -c 'echo hi; gh run rerun 1'`],
  ['ik heavy + sh -c delivery payload', `ik heavy -- sh -c 'ik release deliver'`],
  ['ik heavy, global option + sh -c payload', `ik --agent heavy -- sh -c 'gh workflow run deploy.yml'`],
  ['wrapper bin + delivery', 'ik-heavy -- ik release deliver'],
  ['ik heavy + delivery', 'ik heavy -- ik release deliver'],
  ['nested wrapper bins', 'ik-heavy -- ik-heavy -- gh workflow run deploy.yml'],
  ['wrapper bin inside ik heavy', 'ik heavy -- ik-heavy -- gh workflow run deploy.yml'],
  ['ik heavy inside ik heavy', 'ik heavy -- ik heavy -- gh workflow run deploy.yml'],
  ['wrapper bin inside a prefix', 'sudo ik-heavy -- gh workflow run deploy.yml'],
  ['wrapper bin by path', '/usr/local/bin/ik-heavy -- gh workflow run deploy.yml'],
]

const HEAVY_ALLOWED: [string, string][] = [
  ['wrapper bin + build', 'ik-heavy -- pnpm build'],
  ['ik heavy + build', 'ik heavy -- pnpm build'],
  ['infra-kit heavy + build', 'infra-kit heavy -- pnpm run qa'],
  ['wrapper bin + gh read', 'ik-heavy -- gh run list'],
  ['nested wrapper bins + build', 'ik-heavy -- ik-heavy -- pnpm build'],
]

test('block-deploy denies a guarded command behind the heavy wrapper, in every spelling', () => {
  for (const [label, command] of HEAVY_BLOCKED) {
    const d = decision(command)

    assert.ok(d.denied, `should deny: ${label} — ${command}`)
    assert.equal(d.status, 0, `deny must exit 0 (JSON channel): ${label}`)
  }
})

test('block-deploy allows ordinary commands behind the heavy wrapper', () => {
  for (const [label, command] of HEAVY_ALLOWED) {
    assert.equal(decision(command).denied, false, `should allow: ${label} — ${command}`)
  }
})

test('block-deploy gives a heavy wrapper with nothing after `--` the verdict of an empty command', () => {
  const empty = decision('').denied

  for (const command of ['ik-heavy --', 'ik heavy --', 'infra-kit heavy --', 'ik-heavy']) {
    assert.equal(decision(command).denied, empty, `same verdict as empty: ${command}`)
  }
})

// A package runner in front of the command leaves the runner at argv[0], so the head check never saw
// the command it starts. Each row is the same command the bare form denies, one runner deeper.
const DISPATCH = 'gh workflow run deploy.yml'

const RUNNER_BLOCKED: [string, string][] = [
  ['pnpm exec', `pnpm exec ${DISPATCH}`],
  ['pnpm dlx', `pnpm dlx ${DISPATCH}`],
  ['pnpx', `pnpx ${DISPATCH}`],
  ['npx', `npx ${DISPATCH}`],
  ['npm exec', `npm exec ${DISPATCH}`],
  ['npm x', `npm x ${DISPATCH}`],
  ['yarn exec', `yarn exec ${DISPATCH}`],
  ['yarn dlx', `yarn dlx ${DISPATCH}`],
  ['bunx', `bunx ${DISPATCH}`],
  ['bun x', `bun x ${DISPATCH}`],
  ['pnpm exec, rerun', 'pnpm exec gh run rerun 1'],
  ['pnpm exec, gh api dispatches', `pnpm exec gh api ${PATH} -f a=1`],
  ['pnpm exec, numeric workflow id', 'pnpm exec gh workflow run 12345'],
  ['pnpm exec, delivery', 'pnpm exec ik release deliver'],

  // Value options must not be read as the command.
  ['pnpm --filter x exec', `pnpm --filter x exec ${DISPATCH}`],
  ['pnpm --filter=x exec', `pnpm --filter=x exec ${DISPATCH}`],
  ['pnpm -C dir exec', `pnpm -C apps/x exec ${DISPATCH}`],
  ['pnpm -r exec', `pnpm -r exec ${DISPATCH}`],
  ['pnpm exec with a flag', `pnpm exec -r ${DISPATCH}`],
  ['pnpm dlx -p pkg', `pnpm dlx -p some-pkg ${DISPATCH}`],
  ['npx -p pkg', `npx -p some-pkg ${DISPATCH}`],
  ['npx --package pkg', `npx --package some-pkg ${DISPATCH}`],
  ['npx --package=pkg', `npx --package=some-pkg ${DISPATCH}`],
  ['npx -y', `npx -y ${DISPATCH}`],
  ['npx -c payload', `npx -c "${DISPATCH}"`],
  ['npm exec --', `npm exec -- ${DISPATCH}`],
  ['npm exec -w pkg', `npm exec -w some-pkg -- ${DISPATCH}`],
  ['npm --prefix dir exec', `npm --prefix apps/x exec -- ${DISPATCH}`],
  ['yarn exec --', `yarn exec -- ${DISPATCH}`],
  ['yarn --cwd dir exec', `yarn --cwd apps/x exec ${DISPATCH}`],
  ['bunx -p pkg', `bunx -p some-pkg ${DISPATCH}`],
  ['bun --cwd dir x', `bun --cwd apps/x x ${DISPATCH}`],
  ['pnpm exec by path', `/usr/local/bin/pnpm exec ${DISPATCH}`],
  ['env + runner', `env CI=1 pnpm exec ${DISPATCH}`],
  ['sudo -u + runner', `sudo -u root pnpm exec ${DISPATCH}`],

  // The wrapper is peeled wherever the prefix chain reaches it, behind a runner too.
  ['pnpm exec ik-heavy --', `pnpm exec ik-heavy -- ${DISPATCH}`],
  ['npx ik-heavy --', `npx ik-heavy -- ${DISPATCH}`],
  ['npx -y ik-heavy --', `npx -y ik-heavy -- ${DISPATCH}`],
  ['pnpm dlx ik-heavy --', `pnpm dlx ik-heavy -- ${DISPATCH}`],
  ['bunx ik-heavy --', `bunx ik-heavy -- ${DISPATCH}`],
  ['pnpm --filter x exec ik-heavy --', `pnpm --filter x exec ik-heavy -- ${DISPATCH}`],
  ['runner + ik heavy --', `pnpm exec ik heavy -- ${DISPATCH}`],
  ['runner + infra-kit heavy --', `pnpm exec infra-kit heavy -- ${DISPATCH}`],
  ['npx infra-kit heavy --', `npx infra-kit heavy -- ${DISPATCH}`],
  ['wrapper bin + runner', `ik-heavy -- pnpm exec ${DISPATCH}`],
  ['ik heavy + runner', `ik heavy -- pnpm exec ${DISPATCH}`],
  ['runner + wrapper + runner', `pnpm exec ik-heavy -- npx ${DISPATCH}`],

  // A shell wrapper behind a runner is caught by the whole-command scan.
  ['pnpm exec sh -c', `pnpm exec sh -c '${DISPATCH}'`],
  ['npx bash -c', `npx bash -c '${DISPATCH}'`],
  ['runner + wrapper + sh -c', `pnpm exec ik-heavy -- sh -c '${DISPATCH}'`],
  ['bunx sh -c', `bunx sh -c '${DISPATCH}'`],

  // Nested runners.
  ['pnpm exec npx', `pnpm exec npx ${DISPATCH}`],
  ['npx pnpm exec', `npx pnpm exec ${DISPATCH}`],
  ['pnpm dlx pnpm exec', `pnpm dlx pnpm exec ${DISPATCH}`],
  ['three deep', `pnpm exec npx yarn exec ${DISPATCH}`],
]

const RUNNER_ALLOWED: [string, string][] = [
  ['pnpm exec vitest run', 'pnpm exec vitest run'],
  ['pnpm exec turbo build', 'pnpm exec turbo build'],
  ['npx prettier --check', 'npx prettier --check .'],
  ['pnpm run build', 'pnpm run build'],
  ['pnpm --filter x exec tsc', 'pnpm --filter x exec tsc'],
  ['pnpm exec ik-heavy -- tsc', 'pnpm exec ik-heavy -- tsc --noEmit'],
  ['npx ik-heavy -- tsc', 'npx ik-heavy -- tsc --noEmit'],
  ['pnpm exec gh run list', 'pnpm exec gh run list'],
  ['npx gh run view', 'npx gh run view 1'],
  ['pnpm exec gh workflow view', 'pnpm exec gh workflow view deploy.yml'],
  ['runner + wrapper + gh read', 'pnpm exec ik-heavy -- gh run list'],
  ['pnpm exec ik heavy -- build', 'pnpm exec ik heavy -- pnpm build'],
  ['pnpm test', 'pnpm test'],
  ['pnpm dlx with only a package', 'pnpm dlx cowsay hi'],
  ['yarn run build', 'yarn run build'],
  ['npm run build', 'npm run build'],
  ['bun run build', 'bun run build'],
  ['bare runner', 'npx'],
  ['bare pnpm exec', 'pnpm exec'],
  ['search through a runner', 'pnpm exec rg deliver src/'],
]

test('block-deploy denies a guarded command behind a package runner, with the bare form text', () => {
  for (const [label, command] of RUNNER_BLOCKED) {
    const d = decision(command)

    assert.ok(d.denied, `should deny: ${label} — ${command}`)
    assert.equal(d.status, 0, `deny must exit 0 (JSON channel): ${label}`)
  }
})

test('block-deploy allows ordinary commands behind a package runner', () => {
  for (const [label, command] of RUNNER_ALLOWED) {
    assert.equal(decision(command).denied, false, `should allow: ${label} — ${command}`)
  }
})

test('block-deploy gives a runner-fronted command the verdict and reason of the bare form', () => {
  const bare = [DISPATCH, 'gh run rerun 1', `gh api ${PATH} -f a=1`, 'gh run list', 'gh workflow view deploy.yml']

  for (const command of bare) {
    for (const prefix of ['pnpm exec', 'npx', 'pnpm exec ik-heavy --', 'npx ik-heavy --', 'pnpm exec ik heavy --']) {
      const fronted = decision(`${prefix} ${command}`)
      const direct = decision(command)

      assert.equal(fronted.denied, direct.denied, `${prefix} ${command}`)
      assert.equal(fronted.reason.replace(/\s+/g, ' ').includes('BLOCKED by deploy guard'), direct.denied)
    }
  }

  assert.equal(decision(`pnpm exec ${DISPATCH}`).reason, decision(DISPATCH).reason)
  assert.equal(decision(`npx ik-heavy -- gh run rerun 1`).reason, decision('gh run rerun 1').reason)
})

// Every runner, every sub-command it accepts, every value option in both option positions: a member
// deleted from PACKAGE_RUNNERS leaves one of these rows allowing the dispatch.
test('block-deploy denies a dispatch behind every package-runner entry', () => {
  for (const [runner, spec] of Object.entries(PACKAGE_RUNNERS)) {
    const subcommands = spec.subcommands.length === 0 ? [''] : [...spec.subcommands]

    for (const subcommand of subcommands) {
      const bare = `${runner} ${subcommand} ${DISPATCH}`

      assert.ok(decision(bare).denied, `should deny: ${bare}`)

      for (const option of spec.valueOpts) {
        for (const command of [
          `${runner} ${option} v ${subcommand} ${DISPATCH}`,
          `${runner} ${subcommand} ${option} v ${DISPATCH}`,
        ]) {
          assert.ok(decision(command).denied, `should deny: ${command}`)
        }
      }
    }
  }
})

// The sub-command position matters: any other sub-command runs a script or a package, not a command.
test('block-deploy leaves a runner without its exec sub-command alone', () => {
  for (const [runner, spec] of Object.entries(PACKAGE_RUNNERS)) {
    if (spec.subcommands.length === 0) continue

    const command = `${runner} run-script-name ${DISPATCH.replace('gh', 'echo')}`

    assert.equal(decision(command).denied, false, `should allow: ${command}`)
  }
})

// The splitter is quote-blind, so a `|` inside a quoted regex makes a segment headed by
// `timeout`/`script`/`flock`, which then consumes a value and fails closed on ordinary work.
const SPLIT_ARTEFACTS_AND_WRAPPERS: [string, string][] = [
  ['alternation containing a prefix name', 'rg -n "fatal|timeout" .claude/hooks/'],
  ['alternation containing script', 'rg "hook|script" package.json'],
  ['alternation containing flock', 'rg -n "mutex|flock" src/lib.ts'],
  ['test filter with an alternation', 'pnpm test -- --grep "retry|timeout"'],
  ['flock guarding an ordinary build', 'flock /tmp/build.lock -c "pnpm build"'],
  ['flock with a wait and a lockfile', 'flock -w 5 /var/lock/x -c "pnpm build"'],
  ['timeout with a -- separator', 'timeout 30 -- pnpm test'],
  ['sudo credential refresh', 'sudo -v'],
]

test('block-deploy allows split artefacts and ordinary wrapper usage', () => {
  for (const [label, command] of SPLIT_ARTEFACTS_AND_WRAPPERS) {
    assert.equal(decision(command).denied, false, `should allow: ${label} — ${command}`)
  }
})

// The obvious fix — "unrecognised head plus a later `gh` token" — denies every one of these, since
// `git`/`rg`/`echo` are all unrecognised. They are how the fix itself gets written and rolled back.
const EXECUTOR_CORPUS: [string, string][] = [
  ['commit message naming the fix', 'git commit -m "fix: timeout gh run rerun now denies"'],
  ['grep for the guarded phrase', 'rg "gh run rerun" .claude/hooks/'],
  ['log search for deliver', 'git log --oneline | rg -i deliver'],
  ['rollback', 'git revert --no-edit abc1234'],
  ['the suite itself', 'pnpm run test:claude'],
  ['env assignment before an ordinary command', 'env MSG=x git commit -m "note gh run rerun"'],
]

// C2 / I2: the catch-all lived inside checkRawShell, so it ran only when a wrapper was present,
// while checkHttp needs host and path in the SAME segment. A variable splits them apart.
const ASSEMBLED_NO_WRAPPER: [string, string][] = [
  ['host in a variable, no wrapper anywhere', `A=${HOST} ; curl -X POST $A/${PATH}`],
  ['host + prefix in a variable, no wrapper', `A=${HOST}/repos/o/r ; curl "$A/actions/workflows/w.yml/dispatches"`],
]

// C3: checkInfraKit scanned every token after argv[0] for a bare `deliver`, so any command under
// an infra-tool head that mentioned the word was denied. guard-policy.test.mjs measures it as
// ordinary vocabulary here, which is why the bare token cannot deny alone.
const ORDINARY_DELIVER: [string, string][] = [
  ['search', 'pnpm exec rg deliver src/'],
  ['test filter', 'pnpm test -- --grep deliver'],
  ['script argument', 'node scripts/build.js deliver'],
  ['a package actually named deliver', 'pnpm add deliver'],
]

// The conjunction must still catch the real thing by BOTH routes: the positional sequence, and a
// self-identifying prefixed name. Neither alone suffices — see RE_DELIVER_HEAD's own note.
const REAL_DELIVER: [string, string][] = [
  ['ik release deliver', 'ik release deliver'],
  ['infra-kit spelled out', 'pnpm exec infra-kit release deliver'],
  ['prefixed script name', 'pnpm dx-release-deliver'],
  ['prefixed via run', 'pnpm run dx-release-deliver'],
  ['behind a value-taking prefix', 'timeout 60 ik release deliver'],
]

test('block-deploy allows ordinary commands that merely mention deliver', () => {
  for (const [label, command] of ORDINARY_DELIVER) {
    assert.equal(decision(command).denied, false, `should allow: ${label} — ${command}`)
  }
})

test('block-deploy still denies a real delivery, by both routes', () => {
  for (const [label, command] of REAL_DELIVER) {
    assert.ok(decision(command).denied, `should deny: ${label} — ${command}`)
  }
})

test('block-deploy denies an assembled dispatch endpoint with no shell wrapper present', () => {
  for (const [label, command] of ASSEMBLED_NO_WRAPPER) {
    assert.ok(decision(command).denied, `should deny: ${label} — ${command}`)
  }
})

// The conjunction keeps the fix from locking the room it is in: only the token TOGETHER WITH the
// host means execution.
test('block-deploy still allows searching for the dispatch token alone', () => {
  for (const command of ['rg "/dispatches" .claude/', 'ls dispatches/', 'grep -rn /dispatches docs/']) {
    assert.equal(decision(command).denied, false, `should allow: ${command}`)
  }
})

test('block-deploy denies a guarded command behind a value-taking prefix (no wrapper)', () => {
  for (const [label, command] of PREFIX_BYPASS) {
    assert.ok(decision(command).denied, `should deny: ${label} — ${command}`)
  }
})

test('block-deploy allows ordinary commands that merely name a guarded token', () => {
  for (const [label, command] of EXECUTOR_CORPUS) {
    assert.equal(decision(command).denied, false, `should allow: ${label} — ${command}`)
  }
})

test('block-deploy DENIES every bypass via permissionDecision (exit 0 + deny JSON)', () => {
  for (const [label, command] of BLOCKED) {
    const d = decision(command)

    assert.ok(d.denied, `should deny: ${label}`)
    assert.equal(d.status, 0, `deny must exit 0 (JSON channel): ${label}`)
  }
})

test('block-deploy over-blocks these, knowingly (raw scan is command-wide)', () => {
  for (const [label, command] of BLOCKED_ACCEPTED_FALSE_DENIES) {
    const d = decision(command)

    assert.ok(d.denied, `accepted false deny should deny: ${label}`)
    assert.equal(d.status, 0, label)
  }
})

test('block-deploy allows read paths and non-deploy commands (no deny)', () => {
  for (const [label, command] of ALLOWED) {
    const d = decision(command)

    assert.equal(d.denied, false, `should allow: ${label}`)
    assert.equal(d.status, 0, label)
  }
})

test('block-deploy applies one consistent theory of "deliver" (bare vs self-identifying)', () => {
  for (const [label, command] of ALLOWED_DELIVER_BOUNDARY) {
    const d = decision(command)

    assert.equal(d.denied, false, `should allow: ${label}`)
    assert.equal(d.status, 0, label)
  }
})

test('block-deploy fails closed when prefix stripping consumes the whole command', () => {
  for (const command of [
    // Only prefixes that DO something on their own. `timeout`/`flock`/`script`/`watch`/`setsid`
    // with no operand run nothing, and the quote-blind splitter manufactures exactly that shape
    // from `rg "fatal|timeout" x` — see SPLIT_ARTEFACTS_AND_WRAPPERS.
    'echo x | xargs',
    'sudo',
    // The rest of BARE_PREFIX_FAILS_CLOSED. Each was removable from the set with a green suite:
    // `sudo`/`xargs` above were the only members this test ever pinned.
    'doas',
    'command',
    'builtin',
    'exec',
    'eval',
    'nohup',
    'nice',
    'stdbuf',
  ]) {
    assert.ok(decision(command).denied, `stripped-to-empty must deny, never silently pass: ${command}`)
  }
})

// A bare `env` or `time` starts no other command, so it is not in BARE_PREFIX_FAILS_CLOSED. The
// heredoc row is the shape that denied whole scripts: the quote-blind splitter cuts its body on `|`.
const BARE_ENV_AND_TIME = [
  'env',
  'time',
  'env | grep DOPPLER',
  'env | sort',
  'FOO=1 env',
  'env -i',
  "python3 - <<'EOF'\nprint('env | grep PATH')\nEOF",
]

test('block-deploy allows a bare env or time, which run nothing else', () => {
  for (const command of BARE_ENV_AND_TIME) {
    assert.equal(decision(command).denied, false, `should allow: ${command}`)
  }
})

test('block-deploy still denies a guarded command behind env or time', () => {
  for (const command of ['env gh run rerun 1', 'time gh run rerun 1', 'env -u X ik release deliver']) {
    assert.ok(decision(command).denied, `should deny: ${command}`)
  }
})

// A raw dispatch is denied only when it targets a deploy workflow: named so, or named by an id that
// cannot be read. Every other workflow stays dispatchable, which is why `ghWorkflowRun` stays off.
const DEPLOY_WORKFLOW_RUN = [
  'gh workflow run deploy.yml',
  'gh workflow run deploy-all.yml -f environment=prod',
  'gh workflow run ik-deploy-service.yml --ref main',
  'gh workflow run "Deploy All" -f environment=dev',
  'gh workflow run -R o/r DEPLOY.yml',
  'gh workflow run release.yml -f action=deliver',
  'gh workflow run 12345678',
  'gh workflow run "12345678" --ref main',
  'sudo gh workflow run deploy.yml',
  'timeout 60 /opt/homebrew/bin/gh workflow run deploy.yml',
  'bash -c "gh workflow run deploy.yml"',
  'bash -c "gh workflow run 12345678"',
]

const OTHER_WORKFLOW_RUN = [
  'gh workflow run ci.yml',
  'gh workflow run ci.yml -f retries=3 --ref v1.2.3',
  'gh workflow run publish.yaml -f tag=0.53.0',
  'gh workflow view deploy.yml',
  'gh workflow list',
  'gh run list --workflow deploy.yml',
  'bash -c "gh workflow run ci.yml"',
]

test('block-deploy denies a raw dispatch of a deploy workflow, or of one named by id', () => {
  for (const command of DEPLOY_WORKFLOW_RUN) {
    const d = decision(command)

    assert.ok(d.denied, `should deny: ${command}`)
    assert.match(d.reason, /names a deploy workflow, or one by numeric id/, command)
  }
})

test('block-deploy leaves every other workflow dispatchable, and deploy workflows readable', () => {
  for (const command of OTHER_WORKFLOW_RUN) {
    assert.equal(decision(command).denied, false, `should allow: ${command}`)
  }
})

// `ghWorkflowRun` is switched OFF in BLOCK, so these are ALLOWED today. Asserting that is the honest
// alternative to an env var re-arming the switch behind the suite's back: the tests describe the
// shipped configuration. Arming the rule moves these rows into BLOCKED, and this test failing is
// the reminder to move them. The mechanisms they used to cover — prefix stripping, wrappers, paths —
// are exercised throughout BLOCKED via `gh run rerun`, which is armed, so nothing is lost.
const DISARMED_GH_WORKFLOW_RUN = [
  'gh workflow run ci.yml',
  'sudo gh workflow run x',
  'timeout 60 gh workflow run x',
  '/opt/homebrew/bin/gh workflow run x',
]

test('the disarmed ghWorkflowRun rule really is disarmed — the suite tracks config, not intent', () => {
  for (const command of DISARMED_GH_WORKFLOW_RUN) {
    assert.equal(decision(command).denied, false, `expected allowed while BLOCK.ghWorkflowRun is false: ${command}`)
  }
})

// Boolean assertions make a branch whose only contribution is a better MESSAGE look dead — the
// `gh api` arm is verdict-identical to the catch-all below it, and was nearly deleted for that.
const MESSAGES: [string, RegExp][] = [
  ['gh run rerun 123', /re-executes a previous run, deploy runs included/],
  [`gh api ${PATH} -f ref=main`, /POSTs implicitly/],
  [`bash -c "gh api ${PATH} -f a=1"`, /`gh api` against the workflow-dispatch endpoint inside a shell wrapper/],
  [`bash -c "gh run rerun 1"`, /inside a shell wrapper — re-executes a previous run/],
  [`curl -X POST ${HOST}/${PATH}`, /direct HTTP call to the workflow-dispatch endpoint/],
  ['ik release deliver', /merges the release PR into main and deploys prod/],
  ['dx-release-deliver', /is infra-kit's delivery entrypoint/],
  ['sudo', /failing closed/],
  ['gh workflow run deploy.yml', /names a deploy workflow/],
]

test('block-deploy names the specific rule it denied on, not just "denied"', () => {
  for (const [command, expected] of MESSAGES) {
    const d = decision(command)

    assert.ok(d.denied, `precondition: must deny — ${command}`)
    assert.match(d.reason, expected, `wrong or degraded message for: ${command}`)
  }
})

// The deny text is the only thing the agent sees, so it must carry the way out, not just the refusal.
test('every deny message points at the sanctioned alternative', () => {
  const d = decision('gh run rerun 123')

  assert.match(d.reason, /ik release deploy-all --json --agent/, 'must name the CLI command')
  assert.match(d.reason, /ik release deploy-selected --json --agent/, 'and the selective form')
  assert.match(d.reason, /--yes/, 'and how the confirm gate is passed')
  assert.match(d.reason, /gh run list/, 'and say which reads stay allowed')
})

test('block-deploy fails closed on malformed / empty / missing tool_name (deny JSON)', () => {
  assert.ok(decision(null).denied, 'malformed → deny')
  assert.ok(stdoutOf('').includes('deny'), 'empty stdin → deny')
  assert.ok(stdoutOf(JSON.stringify({ tool_name: '' })).includes('deny'), 'missing tool_name → deny')
})

// The legacy guard crashed on a truthy non-string command, and the crash denied. Reading it as no
// command would be the one way this port could loosen a verdict.
test('block-deploy denies a truthy non-string command instead of reading it as empty', () => {
  for (const command of [5, ['gh run rerun 1'], { a: 1 }, true]) {
    assert.ok(
      stdoutOf(JSON.stringify({ tool_name: 'Bash', tool_input: { command } })).includes('deny'),
      String(command),
    )
  }
})

test('block-deploy ignores non-Bash tools and empty commands (no deny, exit 0)', () => {
  const read = verdictOf(JSON.stringify({ tool_name: 'Read', tool_input: {} }))

  assert.equal(read.kind, 'allow')
  assert.equal(renderClosed('bash-deploy', read).exitCode, 0)
  const empty = verdictOf(JSON.stringify({ tool_name: 'Bash', tool_input: {} }))

  assert.equal(empty.kind, 'allow')
  assert.equal(renderClosed('bash-deploy', empty).exitCode, 0)
})

// The legacy `chmodStrip` case proved the guard denied on POLICY with its exec bit stripped. The lane
// is no longer a file a repo can chmod; what can lose its exec bit is the global `ik-hook`, and then
// the launcher must deny — loudly, naming the lane — rather than pass.
test('the launcher denies when ik-hook is not executable', () => {
  const event = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'gh run list' } })

  const result = runLauncher(copyLauncher(), 'bash-deploy', {
    input: event,
    path: fakeBinDir('echo should-not-run', { mode: 0o644 }),
  })

  assert.equal(result.status, 0)
  const deny = parseDeny(result.stdout)

  assert.ok(deny, `expected deny JSON, got ${JSON.stringify(result.stdout)}`)
  assert.match(deny.reason, /infra-kit bash-deploy hook got no verdict from ik-hook/)
  assert.doesNotMatch(deny.reason, /BLOCKED by deploy guard/)
})
