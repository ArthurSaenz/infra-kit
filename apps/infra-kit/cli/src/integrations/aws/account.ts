import { $ } from 'zx'

/** The id of the account the loaded credentials belong to. */
export const readCallerAccount = async (): Promise<string> => {
  const identity = await $({ quiet: true })`aws sts get-caller-identity --query Account --output text`

  return identity.stdout.trim()
}

/** Rejects when the parameter does not exist in that account, or cannot be read. */
export const readSsmParameter = async (name: string): Promise<string> => {
  const parameter = await $({
    quiet: true,
  })`aws ssm get-parameter --name ${name} --query Parameter.Value --output text`

  return parameter.stdout.trim()
}
