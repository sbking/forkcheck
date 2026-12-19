import { cacheStampedeBuggySource, cacheStampedeFixedSource } from "../guest/search.guest.bundle.ts"
import { defineScenario } from "./scenario.ts"

export const cacheStampede = defineScenario({
  id: "cache-stampede",
  name: "Cache Invalidation Race",
  blurb:
    "A reader loads v1 from the DB and yields; a writer updates the DB to v2 and invalidates the cache before the reader populates it.",
  buggy: {
    summary: "Reader writes stale v1 into the cache after invalidation.",
    source: cacheStampedeBuggySource,
  },
  fixed: {
    summary: "Cache rejects writes older than the invalidation watermark.",
    source: cacheStampedeFixedSource,
  },
})
