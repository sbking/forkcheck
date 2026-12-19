import { outboxRelayBuggySource, outboxRelayFixedSource } from "../guest/search.guest.bundle.ts"
import { defineScenario } from "./scenario.ts"

export const outboxRelay = defineScenario({
  id: "outbox-relay",
  name: "Transactional Outbox",
  blurb:
    "An outbox relay can restart before marking sent, and consumer visibility timeouts can redeliver the same order event.",
  buggy: {
    summary: "Payment sink charges every delivery without deduplicating.",
    source: outboxRelayBuggySource,
  },
  fixed: {
    summary: "Payment sink deduplicates charges atomically by eventId.",
    source: outboxRelayFixedSource,
  },
})
