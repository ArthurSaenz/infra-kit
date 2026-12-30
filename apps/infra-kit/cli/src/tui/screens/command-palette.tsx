import { Box, Text, useApp, useInput } from 'ink'

import { useListFilter } from '../hooks/use-list-filter'
import { useListScreen } from '../hooks/use-list-screen'
import type { PaletteItem } from '../types'
import { ListFrame } from './list-frame'

interface CommandPaletteProps {
  items: PaletteItem[]
  /** Called with the chosen command name; the app then exits. */
  onSelect: (name: string) => void
  /** Called when the user cancels (Ctrl-C / Ctrl-D); the app then exits. Esc never reaches this. */
  onCancel: () => void
  /**
   * Stop the foreground job (Ctrl-Z). ABSENT means suspend is impossible on this platform — the
   * palette stays pure presentation and never inspects `process`; boot.tsx is the platform authority.
   */
  onSuspend?: () => void
}

/**
 * Fuzzy-ish command picker rendered with Ink. Pure presentation: it receives a
 * flat list of commands (already grouped/ordered by the catalog) and returns the
 * selected name. It never executes anything — the caller runs the command via
 * the existing Commander path.
 */
export const CommandPalette = (props: CommandPaletteProps) => {
  const { items, onSelect, onCancel, onSuspend } = props

  const T = {
    hint: hintFor(Boolean(onSuspend)),
    prompt: '❯ ',
    empty: 'No matching commands',
    tiny: 'terminal too short — resize to pick a command',
    more: '…',
  }

  const nameWidth = 24

  const { suspendTerminal } = useApp()
  const { filtered, activeIndex, query, handleNavigation, resetFilter } = useListFilter(items, filterText)
  const screen = useListScreen({ filtered, activeIndex, groupOf })
  const { submitted, finish, layout, view } = screen

  // Back out with nothing picked (Ctrl-C / Ctrl-D). Esc is NOT a caller: it pops the filter only.
  const quit = () => {
    onCancel()
    finish()
  }

  // Hand the terminal back to the user's shell until they `fg`.
  //
  // Ink does all the terminal work for us, in the right order and synchronously: `beginSuspend`
  // settles pending frames, erases the list, restores the cursor and drops raw mode BEFORE our
  // callback runs, and on resume `endSuspend` re-arms raw mode and force-redraws THIS SAME LIVE
  // COMPONENT — so the typed filter survives the suspend. That is why we must NOT call `finish`
  // here: unmounting would throw the query away and give us a blank palette on return.
  //
  // The `.catch` is the PRIMARY guard, not a backstop — never simplify it to `void`. Two 0x1a bytes
  // in one read chunk (a double-tap) are both already queued in Ink's input loop, and `pauseInput`
  // only detaches the stdin listener, so the second one still fires — into a `beginSuspend` that is
  // already suspended, which throws. Harmless (it throws before flipping its own state, and the first
  // suspension still unwinds), but the rejection must be caught: `void` would make it an unhandled
  // rejection that kills the process mid terminal-restore.
  const suspend = () => {
    if (!onSuspend) {
      return
    }

    suspendTerminal(onSuspend).catch(() => {
      // See above: a double Ctrl-Z is a no-op, not a crash.
    })
  }

  /**
   * Ctrl-C / Ctrl-Z, kept out of the `useInput` body so that handler stays under the sonarjs
   * cognitive-complexity ceiling.
   *
   * The palette's Ctrl-Z is a BYTE (0x1a), not a signal: Ink holds stdin in raw mode, which clears
   * termios ISIG, so the tty never generates SIGTSTP here at all. We therefore stop the process GROUP
   * ourselves (kill(0), see ../suspend.ts). The session shell's SIGTSTP handler does the opposite —
   * it self-stops with raise('SIGSTOP') (lib/session/run-session.ts) — and that is CORRECT there,
   * because while a child command holds the foreground the tty is cooked and has already TSTP'd the
   * whole group, leaving only us to follow. DO NOT UNIFY THE TWO.
   */
  const handleCtrlKey = (input: string): boolean => {
    if (input === 'c') {
      quit()

      return true
    }

    // Ctrl-D is the REPL/shell convention for "end of input", and it quits exactly like Ctrl-C above.
    // UNCONDITIONAL, unlike anything Esc does: it ends the session with a filter typed as readily as
    // without one. It is no longer the key the footer names — Ctrl-C is, because that is the one a
    // hand reaches for to abandon a picker — but a shell user's fingers know this one, so it stays.
    if (input === 'd') {
      quit()

      return true
    }

    if (input === 'z') {
      suspend()

      return true
    }

    return false
  }

  useInput((input, key) => {
    if (submitted) {
      return
    }

    // Ctrl-C quits, Ctrl-Z suspends (see handleCtrlKey). Esc pops one level and this palette has
    // exactly one — the filter — so on an empty filter it only returns to the first row, NOT a quit.
    // Popping the root would leave nowhere to land: the session shell has no screen behind the palette,
    // so an Esc that quit would be a quit wearing a back-out's clothes. Quitting is Ctrl-C / Ctrl-D, and
    // only those. Hence `resetFilter`, not `clearQuery`: the first row is wanted with or without a filter.
    if (key.ctrl && handleCtrlKey(input)) {
      return
    }

    if (key.escape) {
      resetFilter()

      return
    }

    if (key.return) {
      const selected = filtered[activeIndex]

      if (selected) {
        onSelect(selected.name)
        finish()
      }

      return
    }

    handleNavigation(input, key)
  })

  let lastGroup = ''

  return (
    <ListFrame screen={screen} query={query} isEmpty={filtered.length === 0} text={T}>
      {view.visible.map((item, position) => {
        const isActive = view.start + position === activeIndex
        const showGroup = layout.groups && item.group !== lastGroup

        lastGroup = item.group

        return (
          <Box flexDirection="column" key={item.name}>
            {/* Blank line between groups (not before the first row of the window). */}
            {showGroup && position > 0 ? <Text> </Text> : null}
            {showGroup ? <Text color="yellow" wrap="truncate">{`— ${item.group} —`}</Text> : null}
            {/* `wrap="truncate"` is load-bearing, not cosmetic: it is what makes "one command = one
                row" true at any width, which is what keeps the frame shorter than the viewport. Ink
                reads the wrap style off the OUTER <Text> only — it squashes the nested <Text> into
                this one's string — so it must live here. */}
            <Text color={isActive ? 'green' : undefined} wrap="truncate">
              {isActive ? '› ' : '  '}
              {item.name.padEnd(nameWidth)} <Text dimColor>{item.description}</Text>
            </Text>
          </Box>
        )
      })}
    </ListFrame>
  )
}

function filterText(item: PaletteItem): string {
  return `${item.name} ${item.description}`
}

function groupOf(item: PaletteItem): string {
  return item.group
}

/**
 * Footer copy. Kept out of the component's `T` because picking between the two is a conditional.
 *
 * Exported so the hint-width guard can measure these strings: they render under `wrap="truncate"`,
 * so a hint of ≥80 columns silently loses its TAIL — and the tail is where the newest keybinding
 * always lands. `Esc clear` is the whole truth, not an abbreviation of one: Esc pops the filter and
 * never quits, so the `quit` beside it is the only advertised way out.
 *
 * That advertised key is Ctrl-C, though Ctrl-D quits identically (see `handleCtrlKey`). Naming only
 * one is a width decision, and Ctrl-C wins it: it is what a hand reaches for to abandon a picker, and
 * it went UNADVERTISED here for as long as the palette existed.
 *
 * The slack this leaves is NOT spendable: restoring `type to filter` to the suspend variant would
 * measure 79 against the guard's `toBeLessThan(80)`, i.e. one column from silently truncating again.
 */
export const HINTS = {
  suspend: 'filter · ↑↓ move · Enter run · Esc clear · Ctrl-C quit · Ctrl-Z suspend',
  plain: 'type to filter · ↑↓ move · Enter run · Esc clear · Ctrl-C quit',
}

/**
 * The footer hint, which advertises Ctrl-Z only where suspending is possible.
 *
 * It sits below the component because `@wl/component-file-order` pins this file to imports → props
 * interface → component with nothing in between.
 *
 * Both strings are SHORTER than the hint they replace, on purpose — the footer renders with
 * `wrap="truncate"`, so anything longer silently loses its tail on a narrow terminal, and the tail is
 * exactly where a newly-added key would land.
 *
 * @example
 * hintFor(true).includes('Ctrl-Z') // => true
 */
const hintFor = (canSuspend: boolean): string => {
  return canSuspend ? HINTS.suspend : HINTS.plain
}
