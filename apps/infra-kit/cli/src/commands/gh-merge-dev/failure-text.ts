import { stripVTControlCharacters } from 'node:util'

/** Room for the rejected refs of a large push or the failing end of a log, without flooding the JSON. */
export const REASON_CAP = 4096

/** The end of a command's output without colour codes: what failed is printed last. */
export const outputTail = (output: string | undefined, cap = REASON_CAP): string => {
  return stripVTControlCharacters(output ?? '')
    .trim()
    .slice(-cap)
}

/**
 * What a failed command said, for a report: its stderr, else its stdout, else the first line of the
 * error itself.
 */
// Only the first line of the message: zx puts its call site and a stack there, and neither says
// anything about the repository.
export const failureText = (error: unknown): string => {
  const { stderr, stdout, message } = error as { stderr?: string; stdout?: string; message?: string }

  return (
    outputTail(stderr) ||
    outputTail(stdout) ||
    outputTail(
      String(message || error)
        .trim()
        .split('\n')[0],
    )
  )
}
