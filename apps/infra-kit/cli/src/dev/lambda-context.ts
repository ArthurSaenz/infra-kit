import type { Context } from 'aws-lambda'
import process from 'node:process'

/** `DEV_SERVER_TIMEOUT_MS` when it parses, else `undefined`: the user's override of every simulated Lambda timeout. */
export const readTimeoutOverrideMs = (): number | undefined => {
  const raw = Number.parseInt(process.env.DEV_SERVER_TIMEOUT_MS ?? '', 10)

  return Number.isNaN(raw) ? undefined : raw
}

/** The Lambda `context` of one local call. The clock of `getRemainingTimeInMillis` starts here. */
export const createLambdaContext = (options: { functionName: string; timeoutMs: number }): Context => {
  const { functionName, timeoutMs } = options
  const startTime = Date.now()
  const datePart = new Date().toISOString().split('T')[0] ?? ''

  return {
    callbackWaitsForEmptyEventLoop: false,
    functionName,
    functionVersion: '1.0.0',
    invokedFunctionArn: `arn:aws:lambda:local:000000000000:function:${functionName}`,
    memoryLimitInMB: '1024',
    awsRequestId: `local-${Date.now()}`,
    logGroupName: `/aws/lambda/${functionName}`,
    logStreamName: `${datePart}/local`,
    getRemainingTimeInMillis: (): number => {
      return Math.max(0, timeoutMs - (Date.now() - startTime))
    },
    done: (_error?: Error, _result?: unknown): void => {},
    fail: (_error: string | Error): void => {},
    succeed: (_messageOrObject: unknown): void => {},
  }
}
