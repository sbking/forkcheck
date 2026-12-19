import { tokenRefreshBuggySource, tokenRefreshFixedSource } from "../guest/search.guest.bundle.ts"
import { defineScenario } from "./scenario.ts"

export const tokenRefresh = defineScenario({
  id: "token-refresh",
  name: "Token Refresh Stampede",
  blurb:
    "Two concurrent API calls hit 401 on a single-use OAuth refresh token server. Reusing a rotated token revokes the session.",
  buggy: {
    summary: "Both requests independently send the same refresh token.",
    source: tokenRefreshBuggySource,
  },
  fixed: {
    summary: "Concurrent callers join the single in-flight refresh.",
    source: tokenRefreshFixedSource,
  },
})
