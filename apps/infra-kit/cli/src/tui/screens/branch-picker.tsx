import { Text, useInput } from 'ink'

import type { BranchPickerItem } from '../../lib/prompts/types'
import { useListFilter } from '../hooks/use-list-filter'
import { useListScreen } from '../hooks/use-list-screen'
import { ListFrame } from './list-frame'

interface BranchPickerProps {
  items: BranchPickerItem[]
  /** Called with the chosen item's value; the app then exits. */
  onSelect: (value: string) => void
  /** Called when the user cancels (Esc / Ctrl-C); the app then exits. */
  onCancel: () => void
}

/**
 * Searchable single-select branch picker rendered with Ink. Mirrors
 * `CommandPalette` minus the group headers: type-to-filter over label +
 * description, ↑↓ wrap-around, Enter selects the active item's *value*.
 *
 * Like the palette, the list is WINDOWED to the terminal height. That is a safety
 * requirement, not a nicety: a repo with ~20 open releases produced a frame taller
 * than an 80x24 window, and an overflowing Ink frame corrupts the cursor and welds
 * the next frame onto the command's own output. See `palette-window.ts`.
 */
export const BranchPicker = (props: BranchPickerProps) => {
  const { items, onSelect, onCancel } = props

  const T = BRANCH_PICKER_TEXT

  const labelWidth = items.reduce((max, item) => {
    return Math.max(max, item.label.length)
  }, 0)

  const { filtered, activeIndex, query, handleNavigation, clearQuery } = useListFilter(items, filterText)
  const screen = useListScreen({ filtered, activeIndex })
  const { submitted, finish, view } = screen

  const cancel = () => {
    onCancel()
    finish()
  }

  useInput((input, key) => {
    if (submitted) {
      return
    }

    if (key.ctrl && input === 'c') {
      cancel()

      return
    }

    // Esc pops the innermost stateful thing: a typed filter first, the picker only once
    // there is no filter left to clear. `clearQuery` returning false IS that ladder.
    if (key.escape) {
      if (!clearQuery()) {
        cancel()
      }

      return
    }

    if (key.return) {
      const selected = filtered[activeIndex]

      if (selected) {
        onSelect(selected.value)
        finish()
      }

      return
    }

    handleNavigation(input, key)
  })

  return (
    <ListFrame screen={screen} query={query} isEmpty={filtered.length === 0} text={T}>
      {view.visible.map((item, position) => {
        const isActive = view.start + position === activeIndex

        // `wrap="truncate"` keeps one branch = one row at any width (a long branch name would
        // otherwise wrap and make the frame taller than this component believes). Ink reads the wrap
        // style off the OUTER <Text> only, so it must live here, not on the nested description.
        return (
          <Text color={labelColor(item.type, isActive)} key={item.value} wrap="truncate">
            {isActive ? '› ' : '  '}
            {item.label.padEnd(labelWidth)} <Text dimColor>{item.description ?? ''}</Text>
          </Text>
        )
      })}
    </ListFrame>
  )
}

/**
 * Colour for a row's label, derived from the release type. Kept a plain lookup so
 * an unknown/absent type simply falls through to the default (green when active).
 */
function labelColor(type: string | undefined, isActive: boolean): string | undefined {
  if (type === 'hotfix') {
    return 'red'
  }

  return isActive ? 'green' : undefined
}

function filterText(item: BranchPickerItem): string {
  return `${item.label} ${item.description ?? ''}`
}

/**
 * Static screen copy. Module-scoped and exported so the hint-width guard can measure it:
 * these strings render under `wrap="truncate"`, so a hint of ≥80 columns silently loses
 * its tail at the common terminal width — and the tail is where the Esc hint lives.
 */
export const BRANCH_PICKER_TEXT = {
  hint: 'type to filter · ↑↓ move · Enter select · Esc clear/cancel',
  prompt: '❯ ',
  empty: 'No matching branches',
  tiny: 'terminal too short — resize to pick a branch',
  more: '…',
}
