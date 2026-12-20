/**
 * The forkcheck guest engine entry types and module layout.
 *
 * The engine itself is split into focused modules under `src/guest/search/`:
 * - `types.ts`: shared guest types and operation configs
 * - `encoding.ts`: deterministic value encoder and async schedule counting
 * - `effects.ts`: ForkScript algebraic effect definitions (`Search`, `Actor`, `Fx.Schedule`)
 * - `kernel.ts`: the `runModel` actor scheduler and `CheckAPI` implementation
 * - `explore.ts`: Hybrid, BFS and DFS search with replay, prefix rooting, and stat rollups
 * - `inspect.ts`: linear branch-path spine and trace replay
 * - `expand.ts`: breadth-first prefix tree expansion
 *
 * `scripts/build-guest.ts` strips and assembles these modules with the models under `src/guest/models/`
 * and the canonical agent skill into `search.guest.bundle.ts`.
 */
import type { expandPrefix } from "./search/expand.ts"
import type { explore } from "./search/explore.ts"
import type { inspectPath } from "./search/inspect.ts"

export type { ExpandConfig, ExploreConfig, InspectConfig } from "./search/types.ts"

export type GuestOperations = {
  readonly explore: typeof explore
  readonly inspectPath: typeof inspectPath
  readonly expandPrefix: typeof expandPrefix
}

export type GuestOperation = keyof GuestOperations
