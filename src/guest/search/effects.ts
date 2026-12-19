import type { FxGlobal } from "forkscript/effect"

import type { BranchRequest } from "./types.ts"

declare const Fx: FxGlobal

export function defineSearchEffect() {
  return Fx.define<{
    branch(request: BranchRequest): number
    prune(): never
  }>("Search", { lexical: true })
}

export function defineActorEffect() {
  return Fx.define<{ yield(condition: (() => boolean) | null): void }>("Actor", { lexical: true })
}

export function defineMicrotaskEffect() {
  // Matches ForkScript's built-in named `Fx.Schedule` operation emitted by `Fx.runDelimited`.
  return Fx.define<{ Schedule(readyCount: number): number }>("Fx")
}
