import type { CheckAPI } from "forkcheck"

export default function childCancel(check: CheckAPI) {
  type ScopeState = "active" | "cancelled"
  const INITIAL_GENERATION = 1

  let scopeState: ScopeState = "active"
  let generation = INITIAL_GENERATION
  let cancelledGeneration: number | null = null
  let committedGeneration: number | null = null

  check.watch(() => ({
    scopeState,
    generation,
    committedGeneration,
  }))

  function spawnChild(name: string, childGeneration: number) {
    check.spawn(name, () => {
      check.step(`started in gen ${childGeneration}`)
      check.yield(`computing result for gen ${childGeneration}`, {
        name,
        childGeneration,
      })

      if (scopeState !== "active" || childGeneration !== generation) {
        check.step(`drops stale completion from gen ${childGeneration}`)
        return
      }
      committedGeneration = childGeneration
      check.step(`committed result for gen ${childGeneration}`)
    })
  }

  spawnChild("workerA", INITIAL_GENERATION)

  check.spawn("parent", () => {
    check.yield()
    if (!check.maybe("parent cancels scope")) return

    scopeState = "cancelled"
    generation++
    cancelledGeneration = generation
    committedGeneration = null
    check.step(`cancelled scope (now gen ${generation})`)

    if (check.maybe("parent spawns replacement scope")) {
      check.yield()
      scopeState = "active"
      generation++
      check.step(`spawned replacement scope gen ${generation}`)
      spawnChild("workerB", generation)
    }
  })

  check.join()

  check.assert(
    !(scopeState === "active" && generation === cancelledGeneration),
    "Stale child completion reactivated a cancelled scope",
  )
  check.assert(
    committedGeneration === null || committedGeneration === generation,
    `Stale child from gen ${committedGeneration} overwrote gen ${generation}`,
  )
}
