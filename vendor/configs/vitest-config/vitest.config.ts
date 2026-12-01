// Relative import: `dist` may be stale, and a self-reference by package name is circular.
import { defineNodeConfig } from './src/index.js'

export default defineNodeConfig(import.meta.dirname)
