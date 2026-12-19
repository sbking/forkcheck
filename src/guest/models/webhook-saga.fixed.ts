import type { CheckAPI } from "forkcheck"

export default function webhookSaga(check: CheckAPI) {
  const MAX_SHIP_ATTEMPTS = 2
  const MAX_SIDE_EFFECTS = 1
  const SHIP_KEY = "ship"
  const REFUND_KEY = "refund"

  const order = {
    paid: false,
    cancelled: false,
    shipments: 0,
    refunds: 0,
  }
  const seenKeys = new Set<string>()
  let shippedAfterCancel = false

  check.watch(() => ({ ...order, shippedAfterCancel }))

  function fulfillOrder() {
    for (let attempt = 1; attempt <= MAX_SHIP_ATTEMPTS; attempt++) {
      check.yield(`dispatching shipment (attempt ${attempt})`, {
        attempt,
      })

      if (order.cancelled) {
        check.step("fulfillment", "aborts shipment; order cancelled")
        return
      }
      if (!seenKeys.has(SHIP_KEY)) {
        seenKeys.add(SHIP_KEY)
        order.shipments++
        check.step("warehouse", `shipped order (total ${order.shipments})`)
      } else {
        check.step("warehouse", "deduplicated retry via idempotency key")
      }

      if (attempt === 1 && check.maybe("worker crashes before ack")) {
        check.step("fulfillment", "crashed before ack; job will retry")
        continue
      }
      return
    }
  }

  check.spawn("payment", () => {
    check.yield("payment.captured arrives")
    order.paid = true
    if (order.cancelled && !seenKeys.has(REFUND_KEY)) {
      seenKeys.add(REFUND_KEY)
      order.refunds++
      check.step("billing", "issued refund after late payment webhook")
      return
    }
    fulfillOrder()
  })

  function spawnRefund(delivery: number) {
    check.spawn(`refund#${delivery}`, () => {
      check.yield(`refund.requested #${delivery} arrives`, { delivery })
      order.cancelled = true

      if (order.paid && !seenKeys.has(REFUND_KEY)) {
        seenKeys.add(REFUND_KEY)
        order.refunds++
        check.step("billing", `issued refund #${order.refunds}`)
      }
    })
  }

  spawnRefund(1)
  if (check.maybe("duplicate refund webhook")) {
    spawnRefund(2)
  }

  check.join()

  check.assert(
    order.refunds <= MAX_SIDE_EFFECTS,
    `Duplicate refund issued (${order.refunds})`,
  )
  check.assert(
    order.shipments <= MAX_SIDE_EFFECTS,
    `Duplicate shipment dispatched (${order.shipments})`,
  )
  check.assert(!shippedAfterCancel, "Order was shipped after cancellation")
}
