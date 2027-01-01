import { runGit } from 'src/integrations/git'

export const lines = (stdout: string): string[] => {
  return stdout
    .split('\n')
    .map((line) => {
      return line.trim()
    })
    .filter((line) => {
      return line.length > 0
    })
}

export const revParseQuiet = async (cwd: string, ref: string): Promise<string | null> => {
  try {
    return (await runGit(cwd, ['rev-parse', '-q', '--verify', ref])).trim() || null
  } catch {
    return null
  }
}

export const succeeds = (promise: Promise<unknown>): Promise<boolean> => {
  return promise.then(
    () => {
      return true
    },
    () => {
      return false
    },
  )
}
