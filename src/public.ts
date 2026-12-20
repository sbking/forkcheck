import { Option } from "effect"

import type { Scenario } from "./domain/model.ts"
import { agentGuide as guide } from "./guest/search.guest.bundle.ts"
import { findScenario as lookup } from "./models/index.ts"

export { formatResult } from "./format-result.ts"

/** The same offline skill printed by `forkcheck guide`. */
export const agentGuide: string = guide

export type { CheckAPI, ExploreAsyncOptions, SpawnOptions } from "./guest/CheckAPI.ts"

export { scenarios, variantOf } from "./models/index.ts"

export const findScenario = (id: string): Scenario | undefined => Option.getOrUndefined(lookup(id))
