/** The selectors in a `--versions` value: a comma string (the flag) or an array (a direct call). */
export const selectorTokens = (versions: string | string[]): string[] => {
  return (Array.isArray(versions) ? versions : versions.split(','))
    .map((token) => {
      return token.trim()
    })
    .filter((token) => {
      return token.length > 0
    })
}
