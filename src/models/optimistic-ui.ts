import { optimisticUiBuggySource, optimisticUiFixedSource } from "../guest/search.guest.bundle.ts"
import { defineScenario } from "./scenario.ts"

export const optimisticUi = defineScenario({
  id: "optimistic-ui",
  name: "Optimistic UI Race",
  blurb:
    'A user types "fork" then "forkscript". Variable network latency lets the older response arrive after the newer one.',
  buggy: {
    summary: "Every response overwrites the displayed results unconditionally.",
    source: optimisticUiBuggySource,
  },
  fixed: {
    summary: "Responses check that their requestId is still the latest.",
    source: optimisticUiFixedSource,
  },
})
