import { z } from 'zod'

/**
 * Pure (node-free) schema for a consumer repo's deploy manifest. `infra-kit deploy-workflows-generate` reads it and
 * generates the repo's deploy workflows from it, so CI runs plain YAML and never needs the CLI.
 *
 * A separate file rather than a `deploy` key in `infra-kit.json` / `infra-kit.config.ts`: both of those
 * are strict schemas parsed by every installed CLI and by the vite plugin, so a new key would break
 * every teammate and CI build still on an older release. Nothing but `deploy-workflows-generate` reads this file.
 */
export const DEPLOY_CONFIG_FILE = 'infra-kit.deploy.ts'

/** Environment and service names end up in job ids, input keys and secret names. */
const kebabName = z.string().regex(/^[a-z][a-z0-9-]*$/, 'must be lower-case kebab-case, e.g. client-be')

/** A reusable workflow in the consumer's own `.github/workflows/`, by file name. */
const localWorkflowFile = z
  .string()
  .regex(/^[\w.-]+\.ya?ml$/, 'must be a workflow file name in .github/workflows, e.g. _deploy-media-jobs.yml')

const secretName = z.string().regex(/^[A-Z_][A-Z0-9_]*$/, 'must be an upper-case secret name, e.g. MONITORING_IP')

/**
 * The id lands inside a single-quoted `fromJSON('…')` expression of the generated workflow, so the
 * charset is also what keeps a quote or a `${{` out of it.
 */
const dopplerIdentityId = z
  .string()
  .regex(/^[a-z0-9][\w-]{0,127}$/i, 'must be a Doppler identity id: letters, digits, dashes and underscores')

/** Service names become dispatch inputs, so they must not shadow the ones every workflow has. */
const RESERVED_SERVICE_NAMES = new Set(['environment'])

export const deployServiceSchema = z.strictObject({
  /** The only environments this service deploys to. Omitted = every environment. */
  envs: z.array(kebabName).nonempty().optional(),
  /** Environments this service never deploys to; every other one is allowed. Exclusive with `envs`. */
  skipEnvs: z.array(kebabName).nonempty().optional(),
  /** GitHub runner label. Omitted = the shared job's default (`ubuntu-24.04-arm`). */
  runner: z
    .string()
    .regex(/^[\w.-]+$/, 'must be a runner label, e.g. macos-14')
    .optional(),
  /**
   * Deploy through this repo's own reusable workflow instead of `devops/scripts/deploy-<service>.sh`
   * in the shared job. It is called with `branch` and `environment` inputs and `secrets: inherit`.
   */
  workflow: localWorkflowFile.optional(),
  /**
   * Grants the `workflow` job `id-token: write`, so that workflow can sign in with GitHub OIDC (Doppler,
   * AWS): a called workflow gets no more permissions than its caller grants. Omitted = `false`.
   */
  idToken: z.boolean().optional(),
  /**
   * The service's TypeScript deploy, run by `infra-kit deploy-run`, as a repo-relative path; put it in
   * the app it deploys (`apps/client/api/deploy.ts`) and it defaults to that app. Omitted =
   * `devops/scripts/deploy-<service>.sh`.
   */
  deploy: z
    .string()
    .regex(/^(?!.*\.\.)[\w./-]+\.ts$/, 'must be a repo-relative .ts path, e.g. apps/client/api/deploy.ts')
    .optional(),
  /**
   * `false` leaves the service out of the deploy-all workflow; a list keeps it in deploy-all for those
   * environments only, e.g. `['prod']`. Either way it stays selectable wherever it may deploy.
   */
  deployAll: z.union([z.boolean(), z.array(kebabName).nonempty()]).optional(),
  /**
   * Services this one waits for in the same run, e.g. two services that redeploy one API Gateway stage.
   * A dependency that fails stops it; one that was not selected or not offered here does not.
   */
  after: z.array(kebabName).nonempty().optional(),
  /**
   * Makes the service a step rather than a checkbox, e.g. DB migrations: it runs whenever one of these
   * services deploys, before them, and its failure stops them.
   */
  runsBefore: z.array(kebabName).nonempty().optional(),
})

type ServiceMap = Record<string, z.infer<typeof deployServiceSchema>>

/** Every service mapped to the ones it waits for, whether named by its `after` or by a step's `runsBefore`. */
export const serviceDependencies = (services: ServiceMap): Map<string, string[]> => {
  const dependencies = new Map(
    Object.entries(services).map(([name, service]) => {
      return [name, [...(service.after ?? [])]]
    }),
  )

  for (const [step, service] of Object.entries(services)) {
    for (const target of service.runsBefore ?? []) dependencies.get(target)?.push(step)
  }

  return dependencies
}

const checkServices = (services: ServiceMap, ctx: z.RefinementCtx): void => {
  for (const [name, service] of Object.entries(services)) {
    if (RESERVED_SERVICE_NAMES.has(name)) {
      ctx.addIssue({ code: 'custom', path: ['services', name], message: 'is a dispatch input of its own' })
    }

    if (service.workflow !== undefined && service.deploy !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['services', name], message: 'set workflow or deploy, not both' })
    }

    if (service.idToken !== undefined && service.workflow === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['services', name, 'idToken'],
        message: 'idToken needs workflow: the shared job already gets id-token when doppler signs in with OIDC',
      })
    }

    if (service.envs !== undefined && service.skipEnvs !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['services', name], message: 'set envs or skipEnvs, not both' })
    }
  }
}

const checkServiceOrder = (services: ServiceMap, ctx: z.RefinementCtx): void => {
  for (const [name, service] of Object.entries(services)) {
    for (const key of ['after', 'runsBefore'] as const) {
      for (const [index, other] of (service[key] ?? []).entries()) {
        if (other === name) {
          ctx.addIssue({ code: 'custom', path: ['services', name, key, index], message: 'names the service itself' })
        } else if (!(other in services)) {
          ctx.addIssue({ code: 'custom', path: ['services', name, key, index], message: `no service '${other}'` })
        }
      }
    }

    if (service.runsBefore !== undefined && service.deployAll !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['services', name],
        message: 'a runsBefore step deploys with its services, so deployAll does not apply',
      })
    }
  }

  const dependencies = serviceDependencies(services)
  const done = new Set<string>()
  const visiting = new Set<string>()

  const visit = (name: string, chain: string[]): void => {
    if (done.has(name)) return

    if (visiting.has(name)) {
      ctx.addIssue({ code: 'custom', path: ['services'], message: `order cycle: ${[...chain, name].join(' → ')}` })

      return
    }

    visiting.add(name)

    for (const dependency of dependencies.get(name) ?? []) visit(dependency, [...chain, name])

    visiting.delete(name)
    done.add(name)
  }

  for (const name of dependencies.keys()) visit(name, [])
}

/**
 * An entry for an unknown environment is a typo that leaves the intended one without an id. A declared
 * environment may have none: it deploys without Doppler, which is how a repo moves over one at a time.
 */
const checkIdentityIds = (
  environments: string[],
  doppler: { identityId?: string; identityIds?: Record<string, string> } | undefined,
  ctx: z.RefinementCtx,
): void => {
  const identityIds = doppler?.identityIds

  if (identityIds === undefined) return

  if (doppler?.identityId !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['doppler'], message: 'set identityId or identityIds, not both' })
  }

  for (const environment of Object.keys(identityIds)) {
    if (!environments.includes(environment)) {
      ctx.addIssue({
        code: 'custom',
        path: ['doppler', 'identityIds', environment],
        message: `must be one of environments (${environments.join(', ')})`,
      })
    }
  }

  if (Object.keys(identityIds).length === 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['doppler', 'identityIds'],
      message: 'name at least one environment, or remove identityIds to sign in with the token',
    })
  }
}

export const deployConfigSchema = z
  .strictObject({
    /**
     * The `<project>` in this repo's `/<project>/...` SSM parameters, e.g. `hulyo`, so a deploy script
     * shared across repos reads its parameters without hard-coding the prefix.
     */
    project: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]*$/, 'must be lower-case letters, digits and dashes, e.g. hulyo')
      .optional(),
    /** The environments the generated workflows offer, in dispatch-menu order. */
    environments: z.array(kebabName).nonempty(),
    /** Preselected in the dispatch menu. Omitted = the first environment. */
    defaultEnvironment: kebabName.optional(),
    /** Every deployable service, keyed by its `devops/scripts/deploy-<name>.sh` suffix, in menu order. */
    services: z.record(kebabName, deployServiceSchema),
    /** Reusable workflows applied before any service deploys; skippable per run. */
    terraform: z.array(localWorkflowFile).optional(),
    /**
     * Reusable workflows run after terraform (applied or skipped) and before any service, e.g. publishing
     * a Lambda layer the services resolve at deploy time. Not skipped with terraform; a failure stops every service.
     */
    preDeploy: z.array(localWorkflowFile).optional(),
    /** Reusable workflow called once every deploy job finished without a failure. */
    notifySuccess: localWorkflowFile.optional(),
    /** Repo secrets exported, under the same name, to every deploy script. */
    extraEnv: z.array(secretName).optional(),
    /**
     * Minutes the deploy step of the shared job may run. Omitted = the shared job's default, 25. A
     * timed-out step fails and keeps its logs, where a job cancelled at GitHub's 360-minute cap loses them.
     */
    deployTimeoutMinutes: z.number().int().min(1).max(360).optional(),
    /**
     * Generate under the v1 names, `deploy-all.yml` and `deploy-selected-services.yml`, replacing the
     * hand-written files. Those are the files `infra-kit release deploy-*` dispatches, so the manifest
     * becomes what the CLI deploys and reads its service gates from. Omitted = the `-v2` pilot files,
     * which the CLI ignores. A repo that delivers prod needs `prod` in `environments` first: delivery
     * dispatches `deploy-all.yml` with it.
     */
    replaceV1: z.boolean().optional(),
    /**
     * The deploy job also reads its environment from this Doppler project, config = the dispatched
     * environment. A GitHub secret the job is passed wins (`<env>_AWS_*`, `SERVERLESS_ACCESS_KEY`, Slack,
     * `extraEnv`); Doppler supplies the values GitHub has no secret for, an `AWS_DEPLOY_ROLE_ARN` to
     * assume, and every other variable the deploy scripts read.
     *
     * The job signs in with the `<env>_DOPPLER_TOKEN` secret, or with GitHub OIDC when `identityId` or
     * `identityIds` is set. An identity id is not a secret: Doppler honours it only for a GitHub token
     * whose claims match the identity. With OIDC every deploy job gets `id-token: write` and no Doppler
     * token is passed.
     */
    doppler: z
      .strictObject({
        project: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/, 'must be a Doppler project name, e.g. nomadream'),
        /**
         * One Doppler Service Account Identity for every environment. Its subject in Doppler must accept
         * each of them (`repo:<owner>/<repo>:environment:*`), so any environment's job can read any config
         * the service account can; use `identityIds` when `prod` needs an identity of its own.
         */
        identityId: dopplerIdentityId.optional(),
        /**
         * The identity per environment, instead of `identityId`. An environment without an entry reads
         * nothing from Doppler and deploys on the GitHub secrets alone, so a repo can move over one
         * environment at a time; an identity of its own for `prod` stops a job in another environment
         * from reading the prod config.
         */
        identityIds: z.record(kebabName, dopplerIdentityId).optional(),
      })
      .optional(),
  })
  .superRefine((config, ctx) => {
    if (Object.keys(config.services).length === 0) {
      ctx.addIssue({ code: 'custom', path: ['services'], message: 'declare at least one service' })
    }

    checkServices(config.services, ctx)
    checkServiceOrder(config.services, ctx)

    for (const [index, file] of (config.preDeploy ?? []).entries()) {
      if (config.terraform?.includes(file)) {
        ctx.addIssue({ code: 'custom', path: ['preDeploy', index], message: 'already listed under terraform' })
      }
    }

    checkIdentityIds(config.environments, config.doppler, ctx)

    if (config.defaultEnvironment !== undefined && !config.environments.includes(config.defaultEnvironment)) {
      ctx.addIssue({
        code: 'custom',
        path: ['defaultEnvironment'],
        message: `must be one of environments (${config.environments.join(', ')})`,
      })
    }
  })

export type DeployService = z.infer<typeof deployServiceSchema>
export type DeployConfig = z.infer<typeof deployConfigSchema>

/**
 * Identity helper for authoring a type-safe `infra-kit.deploy.ts`.
 *
 * A manifest can equally use `import type { DeployConfig }` with `satisfies DeployConfig`: the type
 * import is erased when the CLI loads the file, so it keeps working against an older installed
 * `@slip-stream-kit/config` that predates this helper.
 *
 * @example
 * export default defineDeployConfig({
 *   environments: ['dev', 'stage'],
 *   services: { 'client-be': {}, 'client-fe': { runner: 'macos-14' } },
 * })
 */
export const defineDeployConfig = (config: DeployConfig): DeployConfig => {
  return config
}
