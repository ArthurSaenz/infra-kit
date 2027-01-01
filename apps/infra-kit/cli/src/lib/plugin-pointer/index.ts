export { listUninstalledEnabledPlugins, readProjectEnabledPlugins } from './enabled-plugins'
export type { EnabledPlugin } from './enabled-plugins'
export { installPluginForProject } from './install-plugin'
export type { PluginInstallOutcome } from './install-plugin'
export {
  hasMarketplaceRegistration,
  listProjectPluginInstallations,
  readInstalledPluginVersion,
  resolvePluginInstall,
} from './install-state'
export type { PluginInstallation, PluginInstallState } from './install-state'
export { inspectLegacyMcpRegistration, matchesInfraKitServerEntry } from './mcp-registration'
export type { McpRegistration } from './mcp-registration'
export {
  ensurePluginPointer,
  MARKETPLACE_ADD_COMMAND,
  PLUGIN_INSTALL_COMMAND,
  PLUGIN_UPDATE_COMMAND,
} from './plugin-pointer'
export type { PluginPointerResult } from './plugin-pointer'
