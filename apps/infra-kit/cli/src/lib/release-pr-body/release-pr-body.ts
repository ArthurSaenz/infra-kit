/**
 * The body of a release PR: the Jira fix-version link, then the description when there is one.
 *
 * Single home for a rule that was written out twice, byte for byte — once where the PR is opened
 * and once where its description is edited. Two copies of a format string drift silently, and the
 * drift only shows up as a PR whose body no longer matches what the other command would write.
 */
export const buildReleasePrBody = (jiraVersionUrl: string, description?: string): string => {
  return (description ?? '').trim() !== '' ? `${jiraVersionUrl}\n\n${description}` : `${jiraVersionUrl} \n`
}

/**
 * The Jira fix-version id embedded in a release PR body by {@link buildReleasePrBody}, or `null`.
 *
 * CRLF is normalised first because GitHub may rewrite line endings of a body edited in the web UI.
 */
export const parseJiraVersionIdFromPrBody = (body: string): string | null => {
  const normalized = body.replaceAll('\r\n', '\n').trim()

  return /\/versions\/(\d+)\//.exec(normalized)?.[1] ?? null
}
