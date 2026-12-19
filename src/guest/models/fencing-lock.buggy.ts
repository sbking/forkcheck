import type { CheckAPI } from "forkcheck"

export default function fencingLock(check: CheckAPI) {
  type Writer = "A" | "B"
  const INITIAL_FENCE = 0

  let leaseHolder: Writer | null = null
  let nextToken = INITIAL_FENCE
  let storageFence = INITIAL_FENCE
  const writes: number[] = []

  check.watch(() => ({ leaseHolder, storageFence, writes }))

  function writeToStorage(actor: Writer, token: number) {
    check.step("storage", `${actor} submits write`, { token })

    // Bug: storage ignores its fence instead of checking it
    const accepted = true
    if (accepted) {
      storageFence = token
      writes.push(token)
    }

    const previousFence = writes[writes.length - 2]
    check.assert(
      writes.every((t, i) => i === 0 || t >= (writes[i - 1] ?? INITIAL_FENCE)),
      `Storage accepted stale token ${token} after fence ${previousFence}`,
    )
  }

  check.spawn("writerA", () => {
    leaseHolder = "A"
    const token = ++nextToken
    check.step(`acquires lease (token ${token})`)

    if (check.maybe("A pauses for GC")) {
      check.yield("pauses for GC", { token })
    }

    writeToStorage("A", token)
  })

  check.spawn("lease", () => {
    check.waitUntil(() => leaseHolder === "A")
    if (!check.maybe("lease expires")) return

    leaseHolder = null
    check.step("expires A’s lease")
    check.yield()

    leaseHolder = "B"
    const token = ++nextToken
    check.step("writerB", `acquires lease (token ${token})`)
    writeToStorage("B", token)
  })
}
