/**
 * Where a deploy runs — the one choice this command exists to make explicit.
 *
 * `ci` dispatches the GitHub workflow for a release ref; `local` runs the repo's own
 * devops/scripts/deploy-*.sh here, against the current checkout. The two also differ in WHAT ships
 * (a named ref vs your working tree), but that follows from the runner rather than being a separate
 * axis: there is no path that builds a release ref locally, and none that ships a working tree via
 * CI. The artifact difference is surfaced in the option help and the confirm prompt, where it is
 * useful, instead of being encoded in cryptic flag values.
 */
export const DEPLOY_SOURCES = ['ci', 'local'] as const

export type DeploySource = (typeof DEPLOY_SOURCES)[number]
