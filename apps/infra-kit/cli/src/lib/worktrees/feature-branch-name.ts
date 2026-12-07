import { OperationError } from 'src/lib/errors/operation-error'

import { FEATURE_PREFIX } from './feature-branch'

const MAX_SLUG_LENGTH = 60

const EDGE_CHARS = new Set(['-', '.'])

// A loop, not `/^[-.]+|[-.]+$/`: that regex backtracks super-linearly on long runs.
const trimEdges = (text: string): string => {
  let start = 0
  let end = text.length

  while (start < end && EDGE_CHARS.has(text[start] ?? '')) start += 1
  while (end > start && EDGE_CHARS.has(text[end - 1] ?? '')) end -= 1

  return text.slice(start, end)
}

/** Only an upper-case key counts: `checkout-2 fix` is a plain name, not ticket `checkout-2`. */
const LEADING_TICKET = /^([A-Z][A-Z0-9]+-\d+)(?=$|[\s_-])/

const TICKET_KEY = /^[A-Z][A-Z0-9]+-\d+$/

/** git refuses a ref name that ends in `.lock` (check-ref-format). */
const LOCK_SUFFIX = '.lock'

const stripLockSuffix = (text: string): string => {
  let result = text

  while (result.endsWith(LOCK_SUFFIX)) result = trimEdges(result.slice(0, -LOCK_SUFFIX.length))

  return result
}

/**
 * A branch-safe slug. `/` is flattened too, so `feature/a` and `feature/a/b` can never collide as refs;
 * non-Latin letters become `-` (transliteration is not done).
 *
 * @example
 * slug('Café / Checkout V2') // => 'cafe-checkout-v2'
 */
export const slug = (text: string): string => {
  const flat = text
    .normalize('NFKD')
    .replaceAll(/\p{M}/gu, '')
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]/g, '-')
    .replaceAll(/-+/g, '-')
    // git refuses `..` anywhere in a ref name.
    .replaceAll(/\.{2,}/g, '.')

  // Trimmed again after the cap: the cut can land on a `-`.
  return stripLockSuffix(trimEdges(trimEdges(flat).slice(0, MAX_SLUG_LENGTH)))
}

interface BuildFeatureBranchNameArgs {
  name?: string
  ticket?: string
}

const splitTicket = (args: BuildFeatureBranchNameArgs): { ticket: string; rest: string } => {
  const name = args.name?.trim() ?? ''

  const typedTicket = args.ticket?.trim().toUpperCase()

  if (typedTicket) {
    if (!TICKET_KEY.test(typedTicket)) {
      throw new OperationError(undefined, {
        operation: 'name the feature branch',
        remediation: 'pass a ticket key such as --ticket ABC-123',
        stderrExcerpt: `"${args.ticket}" is not a ticket key`,
      })
    }

    return { ticket: typedTicket, rest: name }
  }

  const match = LEADING_TICKET.exec(name)

  if (!match?.[1]) return { ticket: '', rest: name }

  return { ticket: match[1], rest: name.slice(match[1].length) }
}

/**
 * `feature/<KEY>-<slug>`, `feature/<KEY>` or `feature/<slug>`. The ticket key keeps its case; the rest
 * is {@link slug}ged.
 *
 * @example
 * buildFeatureBranchName({ name: 'ABC-123 checkout v2' }) // => 'feature/ABC-123-checkout-v2'
 * buildFeatureBranchName({ name: 'checkout v2', ticket: 'abc-1' }) // => 'feature/ABC-1-checkout-v2'
 * @throws When the name slugs to nothing and there is no ticket, or `--ticket` is not a key.
 */
export const buildFeatureBranchName = (args: BuildFeatureBranchNameArgs): string => {
  const { ticket, rest } = splitTicket(args)
  const restSlug = slug(rest)

  if (!ticket && !restSlug) {
    throw new OperationError(undefined, {
      operation: 'name the feature branch',
      remediation: 'pass a Latin name or --ticket',
      stderrExcerpt: 'name has no Latin letters or digits',
    })
  }

  return `${FEATURE_PREFIX}${[ticket, restSlug].filter(Boolean).join('-')}`
}
