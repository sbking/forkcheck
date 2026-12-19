import { defineConfig } from "vitest/config"

import { hostTypedArrays } from "./scripts/host-typed-arrays.ts"

export default defineConfig({
  plugins: [hostTypedArrays],
  test: {
    server: { deps: { inline: ["forkscript"] } },
  },
})
