import assert from 'node:assert/strict'
import { afterAll, beforeAll, it as test } from 'vitest'

import { buildIkHook, cleanupHarness, runIkHook } from '../../__tests__/helpers/hook-harness'
import { parseEvent } from '../../event'
import type { HookOutput, Verdict } from '../../verdict'
import { renderOpen } from '../../verdict'
import type { Guard } from '../bash-advise'
import { decideCommand, destructive, devServer, doppler, packageManager, run, style, worktree } from '../bash-advise'

const action = (decision: { action: string } | null): string | null => {
  return decision?.action ?? null
}

const verdictOf = (text: string): Verdict => {
  return run(parseEvent(text), { lane: 'bash-advise', projectDir: null }) as Verdict
}

/** The harness output of the open lane for one Bash command, without a subprocess. */
const dispatch = (command: string): { status: number; stdout: string; stderr: string } => {
  const output: HookOutput = renderOpen(verdictOf(JSON.stringify({ tool_name: 'Bash', tool_input: { command } })))

  return { status: output.exitCode, stdout: output.stdout, stderr: output.stderr }
}

let entryPath = ''

beforeAll(async () => {
  ;({ entryPath } = await buildIkHook())
}, 60_000)

afterAll(() => {
  cleanupHarness()
})

// -------------------------------------------------------------- unit: guard functions

test('destructive: blocks rm -rf / bare force push / SQL drops, ignores safe commands', () => {
  assert.equal(action(destructive.check('rm -rf /tmp/x')), 'block')
  assert.equal(action(destructive.check('rm -fr /tmp/x')), 'block')
  assert.equal(action(destructive.check('sudo rm -rf /tmp/x')), 'block')
  assert.equal(action(destructive.check('git push origin main --force')), 'block')
  assert.equal(action(destructive.check('git push -f origin main')), 'block') // was missed entirely
  assert.equal(action(destructive.check('drop table users')), 'block')
  assert.equal(action(destructive.check('truncate foo')), 'block')
  assert.equal(action(destructive.check('git status')), null)
})

// Flags are scanned as a set, not just the token right after `rm` — `-\S*[rR]` only ever saw the
// first one, so the ordinary `rm -f -r ./dist` walked past a guard built to catch exactly it.
test('destructive: blocks a force push spelled as a +refspec', () => {
  for (const command of ['git push origin +main', 'git push origin +HEAD:main', 'sudo git push origin +feature/x']) {
    assert.equal(action(destructive.check(command)), 'block', command)
  }

  for (const command of ['git push origin main', 'git push origin a+b', 'git commit -m "x +main"']) {
    assert.equal(action(destructive.check(command)), null, command)
  }
})

test('destructive: blocks the git commands that discard the whole working tree', () => {
  for (const command of [
    'git reset --hard',
    'git reset --hard HEAD~3',
    'git reset origin/main --hard',
    'git -C ../other reset --hard',
    'FOO=1 git reset --hard',
    'git clean -fd',
    'git clean -fdx',
    'git clean -d --force',
    'git checkout -- .',
    'git checkout .',
    'git checkout HEAD -- .',
    'git restore .',
    'git restore --source=HEAD --worktree :/',
    'git restore --staged --worktree .',
  ]) {
    const decision = destructive.check(command)

    assert.equal(action(decision), 'block', command)
    assert.match(decision?.action === 'block' ? decision.message : '', /git restore <path>/, command)
  }
})

test('destructive: leaves the recoverable and the named forms alone', () => {
  for (const command of [
    'git reset',
    'git reset --soft HEAD~1',
    'git reset HEAD -- src/a.ts',
    'git clean -n',
    'git clean -nfd',
    'git clean --dry-run -fd',
    'git checkout main',
    'git checkout -b feature/x',
    'git checkout -- src/a.ts',
    'git restore src/a.ts',
    'git restore --staged .',
    'git stash',
    'git commit -m "explain git reset --hard"',
    'rg "git clean -fd" docs',
  ]) {
    assert.equal(action(destructive.check(command)), null, command)
  }
})

test('destructive: rm force+recursive in any order or spelling', () => {
  for (const command of [
    'rm -rf x',
    'rm -fr x',
    'rm -Rf x',
    'rm -r -f x',
    'rm -f -r x',
    'rm --recursive --force x',
    'env FOO=1 rm -rf x',
  ]) {
    assert.equal(action(destructive.check(command)), 'block', command)
  }
})

// BOTH flags are required. Plain recursive delete is routine in a monorepo, and blocking it under
// a "force-remove" label would describe a flag the user did not pass.
test('destructive: recursive without force is allowed', () => {
  assert.equal(action(destructive.check('rm -r dir')), null)
  assert.equal(action(destructive.check('rm -i -r dir')), null)
  assert.equal(action(destructive.check('rm --recursive dir')), null)
  assert.equal(action(destructive.check('rm file.txt')), null)
})

// The guard is now head-anchored, so a pattern quoted INSIDE an argument is no longer mistaken for
// the command being run. Both of these blocked before and were false positives.
test('destructive: no longer fires on its own patterns quoted inside an argument', () => {
  assert.equal(action(destructive.check('echo "rm -rf /"')), null)
  assert.equal(action(destructive.check('git commit -m "remove truncate stuff"')), null)
})

// --force-with-lease is the SAFE force push; blocking it drove people to bare --force.
test('destructive: allows --force-with-lease', () => {
  assert.equal(action(destructive.check('git push --force-with-lease origin main')), null)
  assert.equal(action(destructive.check('git push --force-with-lease')), null)
  assert.equal(action(destructive.check('git push --force-with-lease=origin/main')), null)
  assert.equal(action(destructive.check('git push --force-if-includes')), null)
  assert.equal(action(destructive.check('git push origin my-f-branch')), null) // -f inside a name
})

test('package-manager: blocks every npm/yarn/npx entrypoint, not a hand-picked few', () => {
  for (const command of [
    'npm install',
    'npm i',
    'npm ci', // all three were allowed before
    'npm add lodash',
    'npm exec tsc',
    'npm run build',
    'npm test',
    'npm update',
    'npm uninstall foo',
    'yarn install', // allowed before
    'yarn build', // allowed before
    'yarn add foo',
    'npx tsc', // allowed before
  ]) {
    assert.equal(action(packageManager.check(command)), 'block', command)
  }
})

// Wrapper words shared via hooklib's HEAD_PREFIX. `env FOO=1 npm i` was the sharp one: the bare
// `FOO=1 npm i` spelling was already covered, so missing the `env` form was an inconsistency.
test('package-manager: sees through wrapper-word prefixes', () => {
  for (const command of [
    'env FOO=1 npm i',
    'command npm install',
    'time npm install',
    'nice npm i',
    'exec npm ci',
    'xargs npm install',
    'CI=1 npm ci',
    'sudo npm i -g x',
  ]) {
    assert.equal(action(packageManager.check(command)), 'block', command)
  }
})

// The subcommand IS the unit: `--plain` only drops formatting, so the bare `secrets get X` prints
// the value too. A flag-based rule would block the long spelling and pass the short one.
test('doppler: blocks every secrets read path, flags or not', () => {
  for (const command of [
    'doppler secrets',
    'doppler secrets --only-names',
    'doppler secrets get API_KEY',
    'doppler secrets get API_KEY --plain',
    'doppler secrets get API_KEY --json',
    'doppler secrets download',
    'doppler secrets download --no-file --format env',
    'doppler secrets set FOO=bar',
    'doppler secrets upload .env',
    'env FOO=1 doppler secrets get X', // wrapper words via HEAD_PREFIX
    'sudo doppler secrets download',
  ]) {
    assert.equal(action(doppler.check(command)), 'block', command)
  }
})

// `run` is out of scope in BOTH spellings: `run -- env` leaks exactly as `run --command 'env'`
// does, so blocking one is theater — and blocking both takes out `run -- pnpm build`.
test('doppler: leaves run and the metadata subcommands alone', () => {
  for (const command of [
    'doppler run -- pnpm build',
    'doppler run --command "pnpm build"',
    'doppler setup',
    'doppler me',
    'doppler projects',
    'doppler configure',
    'doppler --version',
    'git commit -m "use doppler secrets get"', // head anchor: quoted, not run
    'rg doppler docs/',
    'cat .doppler.yaml',
  ]) {
    assert.equal(action(doppler.check(command)), null, command)
  }
})

// style must never export scope: its piped-grep allowance depends on reading the whole line.
test('guard scope contracts are what the dispatcher expects', () => {
  assert.equal(doppler.scope, 'segment')
  assert.equal(packageManager.scope, 'segment')
  assert.equal(destructive.scope, 'segment')
  assert.equal(style.scope, undefined)
  assert.equal(devServer.scope, 'segment')
})

test('package-manager: does not fire on pnpm, or on the word npm inside another token', () => {
  for (const command of [
    'pnpm build',
    'pnpm install',
    'pnpx foo',
    'pnpm exec tsc',
    'pnpm dlx foo',
    'pnpm exec npm-run-all', // token boundary, not \b
    'cat /etc/npmrc',
    'rg npm docs/',
    './node_modules/.bin/tsc',
  ]) {
    assert.equal(action(packageManager.check(command)), null, command)
  }
})

test('style: advises (never blocks) on grep/find, stays quiet on piped grep', () => {
  assert.equal(action(style.check('grep foo file')), 'advise')
  assert.equal(action(style.check('find . -name "*.ts"')), 'advise')
  assert.equal(action(style.check('grep foo file | wc -l')), null) // piped -> no nudge
  assert.equal(action(style.check('rg foo')), null)
})

test('dev-server: blocks `pnpm dev`, advises every infra-kit spelling, ignores the status probe', () => {
  for (const command of [
    'pnpm dev',
    'pnpm run dev',
    'pnpm dev:client', // `:` lookahead: script variants are still servers
  ]) {
    assert.equal(action(devServer.check(command)), 'block', command)
  }

  for (const command of [
    'ik dev',
    'ik dev --watch',
    'infra-kit dev api',
    'pnpm exec infra-kit dev --orca',
    'pnpm infra-kit dev', // every doctor INVOCATION spelling
    'env FOO=1 ik dev', // wrapper words via HEAD_PREFIX
  ]) {
    assert.equal(action(devServer.check(command)), 'advise', command)
  }

  for (const command of [
    'pnpm build',
    'pnpm devtools',
    'pnpm dev-status',
    'ik dev-status --json --agent',
    'pnpm exec infra-kit dev-status',
    'infra-kit doctor',
  ]) {
    assert.equal(action(devServer.check(command)), null, command)
  }
})

// The guard BLOCKS, so a false positive is a hard stop on ordinary work.
test('dev-server: does not fire on commands that merely mention the dev script', () => {
  for (const command of [
    'rg "pnpm dev" docs/',
    'echo "run ik dev in your terminal"',
    'git commit -m "docs: explain pnpm dev"',
    'cat notes-pnpm-dev.md',
  ]) {
    assert.equal(action(devServer.check(command)), null, command)
  }
})

test('worktree: blocks add/remove at any path (incl. -C / env prefixes), advises list', () => {
  assert.equal(action(worktree.check('git worktree add ../repo-worktrees/feat')), 'block')
  assert.equal(action(worktree.check('git worktree remove ../repo-worktrees/feat')), 'block')
  assert.equal(action(worktree.check('git -C /repo worktree add ../repo-worktrees/x')), 'block')
  assert.equal(action(worktree.check('FOO=1 git worktree add ../repo-worktrees/x')), 'block')
  assert.equal(action(worktree.check('git worktree add ../fix-post-script-ci-cd')), 'block') // ad-hoc path: no longer exempt
  assert.equal(action(worktree.check('git worktree add /tmp/adhoc')), 'block')
  assert.equal(action(worktree.check('git worktree list')), 'advise')
  assert.equal(action(worktree.check('git commit -m "worktree add note"')), null)
  assert.equal(action(worktree.check('git worktree prune')), null)
})

// -------------------------------------------------------------- dispatcher (in-process)

test('bash-guard blocks when any guard blocks (exit 2)', () => {
  for (const command of [
    'rm -rf /tmp/x',
    'git push origin main --force',
    'npm install',
    'pnpm dev',
    'ik dev && pnpm dev', // a later segment's block beats an earlier segment's advice
    'git worktree list && git worktree add ../adhoc',
    'cd apps/client && pnpm dev', // segment-scoped now: the guard no longer segments itself
    'git worktree add ../repo-worktrees/feat',
    'rm -rf /tmp/x && npm install', // multiple guards -> first block wins
    'cd /repo && git worktree add ../repo-worktrees/x', // segment-scoped: ^ anchor survives the &&
    'echo hi; git worktree add ../adhoc',
    'cd apps/client && npm install', // segment-scoped: the hole that motivated the split
    'echo hi; yarn install',
    'doppler secrets get API_KEY',
    'cd apps/api && doppler secrets download --no-file', // segment-scoped: ^ anchor survives the &&
  ]) {
    assert.equal(dispatch(command).status, 2, command)
  }
})

test('bash-guard allows clean commands (exit 0)', () => {
  for (const command of [
    'git status',
    'ls -la',
    'pnpm build',
    'grep foo file | wc -l',
    'git push --force-with-lease origin main',
    'pnpm exec npm-run-all',
    'doppler run -- pnpm build',
    'doppler setup',
  ]) {
    assert.equal(dispatch(command).status, 0, command)
  }
})

// A style tip must cost nothing: the command still runs, the advice rides along as context.
test('bash-guard advises rather than blocks on grep (exit 0 + additionalContext)', () => {
  const res = dispatch('grep foo file')

  assert.equal(res.status, 0)
  assert.match(res.stdout, /additionalContext/)
  assert.match(res.stdout, /ripgrep/)
})

// Segmentation is opt-in per guard: style must keep reading the whole line, or its piped-grep
// allowance would flip to a block.
test('bash-guard does not segment the whole-line style guard', () => {
  assert.equal(dispatch('rg foo | grep bar').status, 0)
})

test('bash-guard advises on git worktree list (exit 0 + additionalContext)', () => {
  const res = dispatch('git worktree list')

  assert.equal(res.status, 0)
  assert.match(res.stdout, /additionalContext/)
})

test('bash-guard lets agents run `ik dev`, advising a background run', () => {
  for (const command of ['ik dev client', 'cd ../repo-worktrees/feature/x && pnpm exec infra-kit dev']) {
    const res = dispatch(command)

    assert.equal(res.status, 0, command)
    assert.match(res.stdout, /run_in_background/, command)
  }
})

test('bash-guard ignores non-Bash tools and fails open on malformed input', () => {
  assert.equal(renderOpen(verdictOf(JSON.stringify({ tool_name: 'Read', tool_input: {} }))).exitCode, 0)
  assert.equal(renderOpen(verdictOf('{bad json')).exitCode, 0)
})

// A guard bug must cost its own advice, never the command: the throw is skipped and later guards run.
test('a guard that throws fails open, and the guards after it still decide', () => {
  const failures: string[] = []

  const broken: Guard = {
    name: 'broken',
    check() {
      throw new Error('boom')
    },
  }

  const verdict = decideCommand(
    'npm install',
    (guard) => {
      return failures.push(guard.name)
    },
    [broken, packageManager],
  )

  assert.equal(verdict.kind, 'block')
  assert.deepEqual(failures, ['broken'])
  assert.equal(decideCommand('ls', () => {}, [broken]).kind, 'allow')
})

// One case through the real bin: the dispatcher is reached, a block exits 2 on stderr, advice rides
// on stdout as harness JSON, and a malformed event passes.
test('ik-hook bash-advise dispatches through the built bin', () => {
  const bashEvent = (command: string): string => {
    return JSON.stringify({ tool_name: 'Bash', tool_input: { command } })
  }

  const blocked = runIkHook(entryPath, ['bash-advise'], { input: bashEvent('cd apps/client && npm install') })

  assert.equal(blocked.status, 2)
  assert.match(blocked.stderr, /This is a pnpm workspace/)
  assert.equal(blocked.stdout, '')

  const advised = runIkHook(entryPath, ['bash-advise'], { input: bashEvent('ik dev client') })

  assert.equal(advised.status, 0)
  assert.match(advised.stdout, /run_in_background/)

  assert.deepEqual(runIkHook(entryPath, ['bash-advise'], { input: '{bad json' }), {
    status: 0,
    signal: null,
    stdout: '',
    stderr: '',
  })
})
