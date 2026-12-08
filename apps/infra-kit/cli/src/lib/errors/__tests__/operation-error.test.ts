import { describe, expect, it } from 'vitest'

import { OperationError, excerptStderr } from '../operation-error'

describe('operationError', () => {
  it('formats a minimal message from operation alone', () => {
    const err = new OperationError(new Error('boom'), { operation: 'do the thing' })

    expect(err).toBeInstanceOf(OperationError)
    expect(err.message).toBe('failed to do the thing')
    expect(err.cause).toBeInstanceOf(Error)
    expect(err.operation).toBe('do the thing')
  })

  it('appends a remediation hint when provided', () => {
    const err = new OperationError(new Error('boom'), {
      operation: 'do the thing',
      remediation: 'check the docs',
    })

    expect(err.message).toBe('failed to do the thing — try: check the docs')
    expect(err.remediation).toBe('check the docs')
  })

  it('extracts a stderr excerpt from a zx ProcessOutput-shaped cause', () => {
    const zxLike = { stderr: 'fatal: not a git repository\n(more lines...)' }
    const err = new OperationError(zxLike, { operation: 'run git' })

    expect(err.message).toContain('stderr: fatal: not a git repository')
  })

  it('truncates oversized stderr excerpts', () => {
    const huge = 'X'.repeat(5000)
    const err = new OperationError({ stderr: huge }, { operation: 'run git' })

    expect(err.message.length).toBeLessThan(300 + 'failed to run git — stderr: '.length + 1)
  })

  it('shows the fatal line, not the hint block, for a diverged pull --ff-only', () => {
    const stderr = [
      "hint: Diverging branches can't be fast-forwarded, you need to either:",
      'hint:',
      'hint: \tgit merge --no-ff',
      'hint:',
      'hint: or:',
      'hint:',
      'hint: \tgit rebase',
      'hint:',
      'hint: Disable this message with "git config set advice.diverging false"',
      'fatal: Not possible to fast-forward, aborting.',
    ].join('\n')

    const err = new OperationError({ stderr }, { operation: 'pull dev' })

    expect(err.message).toContain('fatal: Not possible to fast-forward, aborting.')
    expect(err.message).not.toContain('hint:')
  })

  it('prefers an explicit stderrExcerpt over the cause stderr', () => {
    const err = new OperationError(
      { stderr: 'raw zx output' },
      { operation: 'run git', stderrExcerpt: 'curated excerpt' },
    )

    expect(err.message).toContain('stderr: curated excerpt')
    expect(err.message).not.toContain('raw zx output')
  })

  it('preserves the original cause', () => {
    const cause = new Error('underlying')
    const err = new OperationError(cause, { operation: 'do thing' })

    expect(err.cause).toBe(cause)
  })

  it('handles non-Error causes', () => {
    const err = new OperationError('a string', { operation: 'do thing' })

    expect(err.message).toBe('failed to do thing')
    expect(err.cause).toBe('a string')
  })

  describe('excerptStderr', () => {
    it('keeps every decisive line of a protected-branch push rejection', () => {
      const stderr = [
        'remote: error: GH006: Protected branch update failed for refs/heads/dev.',
        'remote: error: Changes must be made through a pull request.',
        'To github.com:org/repo.git',
        ' ! [remote rejected] 3f2a1b4c -> dev (protected branch hook declined)',
        "error: failed to push some refs to 'github.com:org/repo.git'",
      ].join('\n')

      expect(excerptStderr(stderr)).toBe(
        'remote: error: GH006: Protected branch update failed for refs/heads/dev. / ' +
          'remote: error: Changes must be made through a pull request. / ' +
          '! [remote rejected] 3f2a1b4c -> dev (protected branch hook declined) / ' +
          "error: failed to push some refs to 'github.com:org/repo.git'",
      )
    })

    it('hard-cuts a long stderr without whitespace to 300 chars', () => {
      const out = excerptStderr('X'.repeat(5000))

      expect(out).toHaveLength(300)
      expect(out.endsWith(' …')).toBe(true)
    })

    it('never ends in a partial word for a long stderr with spaces', () => {
      const out = excerptStderr('alpha beta gamma '.repeat(300))
      const lastToken = out.slice(0, -2).split(' ').pop()

      expect(out.length).toBeLessThanOrEqual(300)
      expect(out.endsWith(' …')).toBe(true)
      expect(['alpha', 'beta', 'gamma']).toContain(lastToken)
    })

    it('falls back to the raw trimmed stderr when only hints remain', () => {
      expect(excerptStderr('hint: only advice\n\n')).toBe('hint: only advice')
    })
  })
})
