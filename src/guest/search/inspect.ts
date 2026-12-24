import type { FxGlobal } from "forkscript/effect"

import { defineSearchEffect } from "./effects.ts"
import { discardBranch, runModel, type SearchGuard, sliceBounds, withSearchGuard } from "./kernel.ts"
import type { InspectConfig, Session } from "./types.ts"

declare const Fx: FxGlobal

/**
 * Replays one branch path linearly (missing indices take option 0) and returns its spine: every fork with all its
 * options, the steps and watched state between forks, how the branch ended, and its full trace.
 */
export function inspectPath(config: InspectConfig, loadModel: () => unknown) {
  return withSearchGuard((guard) => runInspectPath(config, loadModel, guard))
}

function runInspectPath(config: InspectConfig, loadModel: () => unknown, guard: SearchGuard) {
  const Search = defineSearchEffect()
  const { bounds, asyncTruncated } = sliceBounds()
  const result = Fx.shared<string | null>(null)

  Fx.use(
    Fx.handler(Search, {
      return(): void {},
      prune(k): void {
        discardBranch(k, guard)
      },
    }),
  ).run(() => {
    const spine: Array<unknown> = []
    const finish = (session: Session, kind: string, message: string) => {
      if (kind !== "truncated") guard.pathIndex(config.branchPath, session.branchPath.length)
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

    runModel(Search, loadModel, guard, {
      maxBranches: config.maxBranches,
      asyncTruncated,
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
          return null
        }
        const chosen = guard.pathIndex(config.branchPath, depth, request)
        const snapshotBefore = session.snapshot()
        spine.push({
          depth,
          kind: request.kind,
          prompt: request.prompt,
          chosenIndex: chosen,
          prefixBefore: session.branchPath.slice(),
          prefixAfter: [...session.branchPath, chosen],
          options: request.describe(),
          ...(request.maxAsyncBranches === undefined ? {} : { maxAsyncBranches: request.maxAsyncBranches }),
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

  if (result.value === null) return guard.fatal("inspectPath finished without an outcome")
  return { data: JSON.parse(result.value), bounds: bounds.value }
}
