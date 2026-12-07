export const FEATURE_PREFIX = 'feature/'

/**
 * Normalize a feature name to its branch, accepting it with or without the prefix. Case is kept:
 * ticket keys are upper-case (`feature/ABC-1-x`), and callers that match a typed name against real
 * branches do so case-insensitively.
 *
 * @example
 * toFeatureBranch(' Checkout V2 ') // => 'feature/Checkout-V2'
 * toFeatureBranch('feature/ABC-1-x') // => 'feature/ABC-1-x'
 */
export const toFeatureBranch = (name: string): string => {
  const slug = name
    .trim()
    .replace(/^feature\//, '')
    .replaceAll(/\s+/g, '-')

  return `${FEATURE_PREFIX}${slug}`
}
