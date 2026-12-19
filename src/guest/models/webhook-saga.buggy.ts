import type { CheckAPI } from "forkcheck"

export default function webhookSaga(check: CheckAPI) {
  const MAX_SHIP_ATTEMPTS = 2
  const MAX_SIDE_EFFECTS = 1

  const order = {
    paid: false,
    cancelled: false,
    shipments: 0,
    refunds: 0,
  }
  let shippedAfterCancel = false

  check.watch(() => ({ ...order, shippedAfterCancel }))

  function fulfillOrder() {
    for (let attempt = 1; attempt <= MAX_SHIP_ATTEMPTS; attempt++) {
      check.yield(`dispatching shipment (attempt ${attempt})`, {
        attempt,
      })

      // Bug: ignores cancellation and lacks an idempotency key
      order.shipments++
      if (order.cancelled) shippedAfterCancel = true
      check.step("warehouse", `shipped order (total ${order.shipments})`)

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
    fulfillOrder()
  })

  function spawnRefund(delivery: number) {
    check.spawn(`refund#${delivery}`, () => {
      check.yield(`refund.requested #${delivery} arrives`, { delivery })
      order.cancelled = true

      // Bug: duplicate webhook delivery issues a second refund
      if (order.paid) {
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
