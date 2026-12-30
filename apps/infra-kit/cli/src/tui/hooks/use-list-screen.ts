import { useApp, useWindowSize } from 'ink'
import { useEffect, useState } from 'react'

import { listLayout, paletteWindow } from '../screens/palette-window'
import type { GroupOf, ListLayout, ListWindow } from '../screens/palette-window'

interface ListScreenOptions<T> {
  /** The rows left after filtering, and the active one among them. */
  filtered: T[]
  activeIndex: number
  /** The group header of an item. Omit for a list without headers: every item then costs exactly one row. */
  groupOf?: GroupOf<T>
  /** Rows this screen spends on chrome that the other list screens do not have. */
  extraChromeRows?: number
}

export interface ListScreen<T> {
  /** The screen is on its way out: it draws nothing and must ignore every further key. */
  submitted: boolean
  /** Erase the list, then exit the app. Call it AFTER the screen's own callback. */
  finish: () => void
  layout: ListLayout
  view: ListWindow<T>
}

/**
 * What every list screen (the command palette and both branch pickers) does around its rows: leave
 * without freezing the list into the scrollback, and keep the frame shorter than the terminal while the
 * list scrolls. The keys, the selection and the row drawing stay with each screen.
 */
export const useListScreen = <T>(options: ListScreenOptions<T>): ListScreen<T> => {
  const { filtered, activeIndex, groupOf, extraChromeRows } = options

  const { exit } = useApp()
  const { rows } = useWindowSize()
  // First item in the visible window. Kept in state so the list scrolls by the minimum needed
  // instead of jumping every time the cursor moves.
  const [windowStart, setWindowStart] = useState(0)
  // When set, the screen renders `null` for one frame so Ink erases the list
  // before unmount commits its final frame (Ink's `log.done()` would otherwise
  // freeze the last drawn frame — the list — into the scrollback).
  const [submitted, setSubmitted] = useState(false)

  // Exit only after the empty frame has committed, so the list is wiped first.
  useEffect(() => {
    if (submitted) {
      exit()
    }
  }, [submitted, exit])

  // The slice that fits this terminal, and how much chrome we may spend around it. A frame taller than
  // the viewport corrupts the cursor (see palette-window.ts), so every row is budgeted.
  const layout = listLayout(rows, extraChromeRows)

  const view = paletteWindow(filtered, windowStart, activeIndex, rows, {
    chromeRows: layout.chromeRows,
    // A compact frame drops group headers, so they must not be budgeted for either.
    groupOf: layout.groups ? groupOf : undefined,
  })

  // Commit the scroll position once the frame that used it has rendered.
  useEffect(() => {
    if (view.start !== windowStart) {
      setWindowStart(view.start)
    }
  }, [view.start, windowStart])

  const finish = () => {
    setSubmitted(true)
  }

  return { submitted, finish, layout, view }
}
