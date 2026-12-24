import { defineConfig } from "vitest/config"

import { hostTypedArrays } from "./scripts/host-typed-arrays.ts"

export default defineConfig({
  plugins: [hostTypedArrays],
  test: {
    // Whole searches run in some tests, and shared CI machines can be several times slower.
    testTimeout: 60_000,
    server: { deps: { inline: ["forkscript"] } },
  },
})
