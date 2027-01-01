/**
 * The fix-version id linked from a release PR body (`buildReleasePrBody`), or `null`.
 *
 * CRLF is normalised first because GitHub may rewrite line endings of a body edited in the web UI.
 */
export const parseJiraVersionIdFromPrBody = (body: string): string | null => {
  const normalized = body.replaceAll('\r\n', '\n').trim()

  return /\/versions\/(\d+)\//.exec(normalized)?.[1] ?? null
}
