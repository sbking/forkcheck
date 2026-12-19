import { fencingLockBuggySource, fencingLockFixedSource } from "../guest/search.guest.bundle.ts"
import { defineScenario } from "./scenario.ts"

export const fencingLock = defineScenario({
  id: "fencing-lock",
  name: "Fencing Lock",
  blurb:
    "A lease holder pauses for GC while its lease expires and another writer takes over. Does storage reject the stale token?",
  buggy: {
    summary: "Storage accepts any token without checking its fence.",
    source: fencingLockBuggySource,
  },
  fixed: {
    summary: "Storage rejects any token older than its highest accepted fence.",
    source: fencingLockFixedSource,
  },
})
