// @ts-check
// Runs ik-heavy on a private port base, so a test never touches the real pool on 29100+.
// argv: <portBase> <slotCount> <logDir> <ik-heavy args...>
import process from 'node:process'

import { main } from '../../ik-heavy.mjs'

const [portBase, slotCount, logDir, ...argv] = process.argv.slice(2)

process.exit(await main({ argv, portBase: Number(portBase), slotCount: Number(slotCount), logDir }))
