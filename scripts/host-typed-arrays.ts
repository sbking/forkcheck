import type { Plugin } from "vite"

// ForkScript lists Float16Array as an intrinsic, but Node 22 does not implement it.
export const hostTypedArrays: Plugin = {
  name: "forkcheck-host-typed-arrays",
  transform(code, id) {
    if (!id.endsWith("/forkscript/dist/runtime/objects.js")) {
      return null
    }

    const declaration = /export const typedArrayNames = \[[^\]]+\]/u

    if (!declaration.test(code)) {
      return this.error("Recheck ForkScript's typed array registration on Node 22 before bundling this version")
    }

    return code.replace(declaration, "$&.filter(name => name in globalThis)")
  },
}
