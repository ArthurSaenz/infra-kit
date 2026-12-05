import { defineConfig } from '@slip-stream-kit/config'

// No `build`: the engine has no site of its own; the caller package runs `docs-engine build`.
export default defineConfig(() => {
  return {
    requiredScripts: ['ts-check', 'eslint-check', 'prettier-check', 'test'],
  }
})
