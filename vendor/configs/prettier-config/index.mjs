import { fileURLToPath } from 'node:url'

/**
 * Prettier configuration
 *
 * @see https://prettier.io/docs/en/configuration
 *
 * @param {{ mode?: string }} [options] `'astro+svelte'` adds the Svelte and Astro plugins; anything else is react.
 * @returns {import("prettier").Config}
 */
const config = (options = {}) => {
  const { mode = 'react' } = options

  const basePlugins = ['@trivago/prettier-plugin-sort-imports', 'prettier-plugin-tailwindcss']

  // Add Svelte and Astro plugins if mode is 'astro+svelte'
  if (mode === 'astro+svelte') {
    basePlugins.push('prettier-plugin-svelte', 'prettier-plugin-astro')
  }

  /** @type {import("prettier").Config} */
  const baseConfig = {
    printWidth: 120,
    tabWidth: 2,
    // useTabs: false,
    semi: false,
    singleQuote: true,
    // jsxSingleQuote: false,
    trailingComma: 'all',
    // bracketSpacing: true,
    // jsxBracketSameLine: false,
    arrowParens: 'always',
    // rangeStart: 0,
    // rangeEnd: Infinity,
    // requirePragma: false,
    // insertPragma: false,
    // proseWrap: 'preserve',
    // htmlWhitespaceSensitivity: 'css',
    // quoteProps: 'as-needed',
    // tailwindFunctions: ['clsx'], // https://github.com/tailwindlabs/prettier-plugin-tailwindcss/blob/main/README.md#sorting-classes-in-template-literals
    endOfLine: 'auto',
    importOrder: [
      '^@pkg/(.*)$',
      '^@wl/(.*)$',
      '^src/(.*)$',
      '^#root/entities/(.*)$',
      '^#root/features/(.*)$',
      '^#root/components/(.*)$',
      '^#root/lib/(.*)$',
      '^#root/pages/(.*)$',
      '^[./]',
    ],
    importOrderSeparation: true,
    importOrderSortSpecifiers: true,
    // Absolute paths, not bare names: Prettier's --cache key hashes this option, and the pnpm store path
    // carries the plugin version, so a plugin bump invalidates the cache instead of giving a stale pass.
    plugins: basePlugins.map((name) => fileURLToPath(import.meta.resolve(name))),
  }

  // Add overrides for Svelte and Astro files
  if (mode === 'astro+svelte') {
    baseConfig.overrides = [
      {
        files: '*.svelte',
        options: {
          parser: 'svelte',
        },
      },
      {
        files: '*.astro',
        options: {
          parser: 'astro',
        },
      },
    ]
  }

  return baseConfig
}

export default config
