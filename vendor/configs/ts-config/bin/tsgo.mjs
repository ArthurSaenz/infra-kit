#!/usr/bin/env node
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

// typescript@7 names its bin `tsc`, which typescript@6 already owns in every package's .bin, and its
// `exports` hide the bin file, so it is reached through package.json.
const manifest = createRequire(import.meta.url).resolve('typescript-native/package.json')

await import(pathToFileURL(path.join(path.dirname(manifest), 'bin/tsc')).href)
