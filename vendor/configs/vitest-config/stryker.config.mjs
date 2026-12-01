// The test-mutation scripts build first, so `dist` is current here.
import { defineStrykerConfig } from './dist/stryker.js'

export default defineStrykerConfig(import.meta.dirname)
