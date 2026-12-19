import type { CheckAPI } from "forkcheck"

export default function outboxRelay(check: CheckAPI) {
  const ORDER_EVENT_ID = "order-17"
  const MAX_CHARGES = 1

  const queue: string[] = []
  const chargedEvents = new Set<string>()
  let charges = 0
  let outboxSent = false

  check.watch(() => ({
    outboxSent,
    queueDepth: queue.length,
    charges,
  }))

  check.spawn("relay", () => {
    check.step(`reads pending outbox row ${ORDER_EVENT_ID}`)
    queue.push(ORDER_EVENT_ID)
    check.step(`published ${ORDER_EVENT_ID} to broker`)

    check.yield()
    if (check.maybe("relay restarts before marking sent")) {
      check.step(`restarts and republishes ${ORDER_EVENT_ID}`)
      queue.push(ORDER_EVENT_ID)
    }
    outboxSent = true
    check.step("marks outbox row sent")
  })

  // Idle consumers left waiting once the queue drains are daemons.
  function spawnConsumer(workerId: string) {
    check.spawn(
      workerId,
      () => {
        check.waitUntil(() => queue.length > 0)
        const eventId = queue.shift()
        if (eventId === undefined) return
        check.step(`claims ${eventId}`)
        check.locals({ workerId, eventId })
        check.yield()

        if (check.maybe(`${workerId} visibility timeout`)) {
          check.step(
            "broker",
            `${workerId} lease expired; redelivers ${eventId}`,
          )
          queue.push(eventId)
        }

        if (chargedEvents.has(eventId)) {
          check.step("payments", `${workerId} deduplicated ${eventId}`)
          return
        }
        chargedEvents.add(eventId)
        charges++
        check.step(
          "payments",
          `${workerId} charged ${eventId} (total ${charges})`,
        )
      },
      { daemon: true },
    )
  }

  spawnConsumer("worker1")
  spawnConsumer("worker2")
  check.join()

  check.assert(
    charges <= MAX_CHARGES,
    `Double charge at payment sink: ${charges} charges for ${ORDER_EVENT_ID}`,
  )
}
