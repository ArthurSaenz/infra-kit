// Guards for `isAlreadyStaged` in `scripts/lib/release.mjs`, the one decision in
// `scripts/publish-release.mjs` that turns a failed `npm stage publish` into a pass. It used to
// match any output with "staged" in it, so an auth error that mentioned staging reported success
// with nothing staged. The npm call itself needs the registry and cannot run in a unit suite.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { isAlreadyStaged } from '../../../scripts/lib/release.mjs'

test('S1: a 409 for a version this release already staged passes the step', () => {
  const output = [
    'npm error code E409',
    'npm error 409 Conflict - PUT https://registry.npmjs.org/@slip-stream-kit%2fdocs - Cannot publish over previously staged version',
  ].join('\n')

  assert.equal(isAlreadyStaged(output), true)
})

test('S1b: the 409 npm actually sends for a version that awaits approval passes the step', () => {
  // Verbatim from Release run 47788949075, a re-run after the first run had staged config.
  const output = [
    'npm error code E409',
    'npm error 409 Conflict - POST https://registry.npmjs.org/-/stage/package/@slip-stream-kit%2fconfig - Cannot stage previously published version "0.55.0".',
  ].join('\n')

  assert.equal(isAlreadyStaged(output), true)
})

test('S2: an auth error that mentions staged packages fails the step', () => {
  const output = [
    'npm error code E403',
    'npm error 403 Forbidden - PUT https://registry.npmjs.org/@slip-stream-kit%2fdocs - You do not have permission to publish staged packages',
  ].join('\n')

  assert.equal(isAlreadyStaged(output), false)
})

test('S3: a trusted-publisher refusal that says "already" fails the step', () => {
  const output =
    'npm error code ENEEDAUTH\nnpm error This command requires you to be logged in; the package is already staged elsewhere'

  assert.equal(isAlreadyStaged(output), false)
})

test('S4: a 409 for another reason fails the step', () => {
  assert.equal(isAlreadyStaged('npm error code E409\nnpm error 409 Conflict - PUT - version conflict'), false)
})
