/**
 * Covers the hand-written launcher (`resources/claude-hooks/ik-hook-launcher.mjs`) and the lane table
 * — never build output, so an esbuild bump cannot move it. Bump it on any change to either; the
 * launcher header and `hooks-revision.test.ts` must then be updated to match.
 */
export const HOOKS_REVISION = 1
