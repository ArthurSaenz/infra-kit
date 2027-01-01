import { afterEach, describe, expect, it } from 'vitest'
import { $ } from 'zx'

import { withQuietShell } from '../quiet-shell'

const initial = $.quiet

afterEach(() => {
  $.quiet = initial
})

describe('withQuietShell', () => {
  it.each([true, false])('is quiet inside, and restores %s after a success', async (before) => {
    $.quiet = before

    const inside = await withQuietShell(async () => {
      return $.quiet
    })

    expect(inside).toBe(true)
    expect($.quiet).toBe(before)
  })

  it('restores the flag after a throw, and lets the error through', async () => {
    $.quiet = false

    await expect(
      withQuietShell(async () => {
        throw new Error('step failed')
      }),
    ).rejects.toThrow('step failed')

    expect($.quiet).toBe(false)
  })
})
