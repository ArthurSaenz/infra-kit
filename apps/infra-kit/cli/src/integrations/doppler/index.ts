export {
  buildDopplerNotFoundMessage,
  classifyDopplerAuthFailure,
  classifyDopplerFailure,
  DopplerAuthError,
  matchesDopplerAuthError,
  matchesDopplerAuthFailure,
} from './doppler-errors'
export type { DopplerAuthKind, DopplerFailureKind, DopplerNotFoundKind } from './doppler-errors'
export { getDopplerProject, getIndependentConfigs, probeEnvToken } from './doppler-project'
export type { EnvTokenProbe, EnvTokenProbeOutcome } from './doppler-project'
export { dopplerOidcToken, githubIdToken } from './http/doppler-oidc'
export { fetchDopplerConfig } from './http/fetch-doppler-config'
export type { TokenScope } from './secrets-download'
export {
  assertTokenScope,
  buildDopplerChildEnv,
  downloadDopplerSecrets,
  downloadEnvSecrets,
  downloadWithToken,
  parseDopplerSecretsJson,
  readPayloadValue,
} from './secrets-download'
export { INFRA_KIT_ENV_TOKEN_VAR, resolveEnvToken } from './token-resolver'
export type { EnvTokenSource, ResolvedEnvToken } from './token-resolver'
