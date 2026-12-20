import type { FxGlobal } from "forkscript/effect"

import { defineSearchEffect } from "./effects.ts"
import { runModel } from "./kernel.ts"
import type { InspectConfig, Session } from "./types.ts"

declare const Fx: FxGlobal

/**
 * Replays one branch path linearly (missing indices take option 0) and returns its spine: every fork with all its
 * options, the steps and watched state between forks, how the branch ended, and its full trace.
 */
export function inspectPath(config: InspectConfig, loadModel: () => unknown) {
  const Search = defineSearchEffect()
  const result = Fx.shared<string | null>(null)

  Fx.use(
    Fx.handler(Search, {
      return(): void {},
      prune(k): void {
        k.abort()
      },
    }),
  ).run(() => {
    const spine: Array<unknown> = []
    const finish = (session: Session, kind: string, message: string) => {
      const snapshot = session.snapshot()
      result.value = JSON.stringify({
        actors: session.actors,
        spine,
        terminal: {
          kind,
          message,
          stepsBefore: session.stepBuffer,
          ...(snapshot === undefined ? {} : { snapshot }),
          decisions: session.decisions,
          branchPath: session.branchPath,
        },
        trace: session.trace,
      })
    }

    runModel(Search, loadModel, {
      maxBranches: config.maxBranches,
      microtaskOrder: config.microtaskOrder,
      observe: true,
      fork: (request, session) => {
        const depth = session.branchPath.length
        if (depth >= config.maxDepth) {
          finish(
            session,
            "truncated",
            `Reached maxDepth=${config.maxDepth} (raise maxDepth or --max-depth) along this branch.`,
          )
          Search.prune()
        }
        const requested = depth < config.branchPath.length ? (config.branchPath[depth] ?? 0) : 0
        if (requested >= request.optionCount) {
          throw new Error(`Unavailable ${request.kind} index ${requested} at depth ${depth}. Found ${request.optionCount} options.`)
        }
        const chosen = requested
        const snapshotBefore = session.snapshot()
        spine.push({
          depth,
          kind: request.kind,
          prompt: request.prompt,
          chosenIndex: chosen,
          prefixBefore: session.branchPath.slice(),
          prefixAfter: [...session.branchPath, chosen],
          options: request.describe(),
          stepsBefore: session.stepBuffer,
          ...(snapshotBefore === undefined ? {} : { snapshotBefore }),
          traceIndex: session.trace.length,
        })
        session.stepBuffer = []
        return chosen
      },
      fail: (message, session) => finish(session, "fail", message),
      prune: (session) => finish(session, "pruned", "Pruned by assume(false)."),
      pass: (session) => finish(session, "pass", "All assertions passed on this branch."),
    })
  })

  if (result.value === null) throw new Error("inspectPath finished without an outcome")
  return JSON.parse(result.value)
}
