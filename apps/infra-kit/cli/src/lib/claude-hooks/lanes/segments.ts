// Segment helpers for the advisory lane. The deploy lane keeps its own splitter and tokeniser on
// purpose, so a change here can never reach a deny.

// So a ^-anchored guard still sees `git worktree add` in `cd /repo && git worktree add ...`.
// Two-char operators first. Naive: quoted operators split too, which over-splits, never under.
export const splitIntoSegments = (command: string): string[] => {
  return command
    .replaceAll('&&', '\n')
    .replaceAll('||', '\n')
    .replaceAll(';', '\n')
    .replaceAll('|', '\n')
    .replaceAll('&', '\n')
    .split('\n')
    .map((segment) => {
      return segment.trim()
    })
    .filter(Boolean)
}

// Tokens sitting in front of the real command. A prefix with its own args (`nice -n 10 npm i`)
// still slips through; advisory-only, so not worth the deploy lane's PREFIX_SPECS table here.
export const HEAD_PREFIX = String.raw`^([A-Za-z_][A-Za-z0-9_]*=\S+\s+|(sudo|doas|env|command|builtin|exec|eval|time|nice|nohup|stdbuf|xargs)\s+)*`

// HEAD_PREFIX stripped, so argv[0] is the command that will actually run.
export const argvAfterPrefix = (segment: string): string[] => {
  // eslint-disable-next-line regexp/no-dupe-characters-character-class, regexp/prefer-w, sonarjs/duplicates-in-character-class, sonarjs/concise-regex -- HEAD_PREFIX stays verbatim from the legacy hook (parity, plan S3)
  return segment.trim().replace(new RegExp(HEAD_PREFIX, 'i'), '').split(/\s+/).filter(Boolean)
}
