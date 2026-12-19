import { webhookSagaBuggySource, webhookSagaFixedSource } from "../guest/search.guest.bundle.ts"
import { defineScenario } from "./scenario.ts"

export const webhookSaga = defineScenario({
  id: "webhook-saga",
  name: "Webhook Saga",
  blurb:
    "At-least-once payment and refund webhooks race a fulfillment worker that can crash before acknowledging a shipment.",
  buggy: {
    summary: "Handlers ship after cancel and issue duplicate refunds/shipments.",
    source: webhookSagaBuggySource,
  },
  fixed: {
    summary: "Idempotency keys and cancellation checks guard every side effect.",
    source: webhookSagaFixedSource,
  },
})
