import path from 'node:path'
import { $ } from 'zx'

export const REASON_CAP = 4096

export const stderrOf = (error: unknown): string => {
  const { stderr, message } = error as { stderr?: string; message?: string }

  return String(stderr || message || error)
    .trim()
    .slice(-REASON_CAP)
}

export const git = async (cwd: string, args: string[]): Promise<string> => {
  return (await $({ cwd, quiet: true })`git ${args}`).stdout
}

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

export const nulFields = (stdout: string): string[] => {
  return stdout.split('\0').filter((field) => {
    return field.length > 0
  })
}

export const revParseQuiet = async (cwd: string, ref: string): Promise<string | null> => {
  try {
    return (await git(cwd, ['rev-parse', '-q', '--verify', ref])).trim() || null
  } catch {
    return null
  }
}

export const gitCommonDir = async (cwd: string): Promise<string> => {
  return path.resolve(cwd, (await git(cwd, ['rev-parse', '--git-common-dir'])).trim())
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
