import { childCancelBuggySource, childCancelFixedSource } from "../guest/search.guest.bundle.ts"
import { defineScenario } from "./scenario.ts"

export const childCancel = defineScenario({
  id: "child-cancel",
  name: "Child Task Cancellation",
  blurb:
    "A parent cancels a running worker and spawns a replacement scope while the old worker’s completion is still in flight.",
  buggy: {
    summary: "Stale child completion reactivates or overwrites the parent scope.",
    source: childCancelBuggySource,
  },
  fixed: {
    summary: "Completions verify both active phase and generation match.",
    source: childCancelFixedSource,
  },
})
