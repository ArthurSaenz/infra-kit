import { Box, Text } from 'ink'
import type { ReactNode } from 'react'

import type { ListScreen } from '../hooks/use-list-screen'

interface ListFrameProps {
  screen: ListScreen<unknown>
  /** The current filter query. */
  query: string
  /** No item matches the filter. */
  isEmpty: boolean
  text: { hint: string; prompt: string; empty: string; tiny: string; more: string }
  /** One element per item of `screen.view.visible`. */
  children: ReactNode
  /** Drawn under the list. Its rows must be budgeted through the hook's `extraChromeRows`. */
  footer?: ReactNode
}

/**
 * Everything a list screen draws except its rows. Every line is `wrap="truncate"`, so one line is always
 * one row: that is what keeps the frame as tall as `palette-window.ts` believes it is.
 */
export const ListFrame = (props: ListFrameProps) => {
  const { screen, query, isEmpty, text, children, footer } = props

  const { submitted, layout, view } = screen

  // Final frame: render nothing so Ink erases the list on its way out.
  if (submitted) {
    return null
  }

  // Too short for even one list row plus a prompt. One truncated line always fits.
  if (layout.mode === 'tiny') {
    return (
      <Text dimColor wrap="truncate">
        {text.tiny}
      </Text>
    )
  }

  return (
    <Box flexDirection="column">
      {layout.mode === 'full' ? (
        <Text dimColor wrap="truncate">
          {text.hint}
        </Text>
      ) : null}
      <Box>
        <Text color="cyan">{text.prompt}</Text>
        {/* truncate-START: overflow must eat the head of the filter, never the character being typed. */}
        <Text wrap="truncate-start">{query}</Text>
      </Box>
      <Box flexDirection="column" marginTop={layout.mode === 'full' ? 1 : 0}>
        {isEmpty ? (
          <Text dimColor wrap="truncate">
            {text.empty}
          </Text>
        ) : null}
        {view.hiddenBefore > 0 ? (
          <Text dimColor wrap="truncate">{`${text.more} ${view.hiddenBefore} above`}</Text>
        ) : null}
        {children}
        {view.hiddenAfter > 0 ? <Text dimColor wrap="truncate">{`${text.more} ${view.hiddenAfter} below`}</Text> : null}
      </Box>
      {footer}
    </Box>
  )
}
