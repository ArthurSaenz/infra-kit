import type { Command } from 'commander'

import { featureCreate, featureCreateMcpTool } from 'src/commands/feature-create'
import type { CommandCatalogEntry } from 'src/entry/command-catalog/catalog-entry'

import { emitOutcome } from '../emit-outcome'

const configureFeatureCreate = (cmd: Command): Command => {
  return cmd
    .description('Create a feature/<name> branch from origin/<base> and push it to origin')
    .argument('[name]', 'Feature name; a leading upper-case ticket key such as ABC-123 keeps its case')
    .option('-y, --yes', 'Skip confirmation prompt')
    .option('--name <name>', 'The feature name, as an option (same as the [name] argument)')
    .option('--ticket <key>', 'Ticket key that leads the branch name, e.g. ABC-123')
    .option(
      '-b, --base <branch>',
      'Base: dev (default; the default branch without one), main, or a release, e.g. 1.4.0',
    )
    .option('--no-push', 'Keep the branch local instead of pushing it to origin')
    .action(async (positional: string | undefined, options) => {
      const result = await featureCreate({
        confirmedCommand: options.yes,
        name: options.name ?? positional,
        ticket: options.ticket,
        base: options.base,
        push: options.push,
      })

      emitOutcome(result, result.structuredContent.pushError !== undefined)
    })
}

/** The `feature` group. */
export const registerFeatureCommands = (program: Command): void => {
  const featureGroup = program.command('feature').description('Feature branch commands')

  configureFeatureCreate(featureGroup.command('create'))
}

/** Cross-surface metadata of the commands registered above, in palette order. */
export const featureCatalog: CommandCatalogEntry[] = [
  {
    cliName: 'feature-create',
    menuGroup: 'feature',
    mcpTool: featureCreateMcpTool,
    mcpExposed: true,
    mutating: true,
    groupPath: ['feature', 'create'],
  },
]
