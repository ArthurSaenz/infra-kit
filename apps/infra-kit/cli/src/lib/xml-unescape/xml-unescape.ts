/** The inverse of portless's `xmlEscape`, in the same order it applies (`&amp;` last so it is never re-expanded). */
export const xmlUnescape = (value: string): string => {
  return value
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&')
}
