/**
 * Build the Host half into lib/ as standard ESM. The browser half is a
 * hand-written lazy-CJS factory (client/index.js) and is shipped as-is.
 */
import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts', 'src/shared.ts'],
  outDir: 'lib',
  format: 'esm',
  dts: true,
  clean: true,
})
