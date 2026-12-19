import type { Continuation, FxGlobal } from "forkscript/effect"

import { defineSearchEffect } from "./effects.ts"
import { runModel } from "./kernel.ts"
import type { ExploreConfig, ForkKind, QueuedBranch, Session, TraceEvent } from "./types.ts"

declare const Fx: FxGlobal

/**
 * Searches every interleaving and choice of a model, breadth first (shortest counterexample first) or depth first.
 *
 * Rolls branch outcomes up into per-prefix stat nodes (`[parentId, decision, pass, fail, pruned, trunc]`, flat), up to
 * `maxStatNodes`, so the host can show outcome counts for any prefix without recording the tree. `prefix` roots the
 * search at a branch path; `replayDecisions` replays one branch exactly.
 */
export function explore(config: ExploreConfig, loadModel: () => unknown) {
  const Search = defineSearchEffect()
  const replay = config.replayDecisions
  const prefix = config.prefix

  const metrics = Fx.shared({
    branches: 1,
    completed: 0,
    assumptionsPruned: 0,
    scheduleForks: 0,
    choiceForks: 0,
    maxDepthReached: 0,
    continuationsCaptured: 0,
    continuationsResumed: 0,
    worldsForked: 0,
  })
  const reasons = Fx.shared<Array<string>>([])
  const failures = Fx.shared<Array<string>>([])
  const failureKeys = Fx.shared<Record<string, boolean>>({})
  const actors = Fx.shared<Array<string>>([])
  const stopped = Fx.shared(false)
  const capped = Fx.shared(false)
  const firstPass = Fx.shared<string | null>(null)
  const tree = Fx.shared<Array<string>>([])
  const stats = Fx.shared<Array<number>>([-1, -1, 0, 0, 0, 0])
  const statChildren = Fx.shared<Record<string, number>>({})
  const statFailPaths = Fx.shared<Record<string, string>>({})
  const statOverflow = Fx.shared(false)
  const queue = Fx.shared<Array<QueuedBranch | null>>([])

  const STAT_STRIDE = 6
  const STAT_PASS = 2
  const STAT_FAIL = 3
  const STAT_PRUNED = 4
  const STAT_TRUNC = 5

  const addReason = (reason: string) => {
    if (!reasons.value.includes(reason)) reasons.value.push(reason)
  }

  const addTreeNode = (node: {
    parentId: number | null
    kind: string
    edgeLabel: string
    label: string
    depth: number
    decisions: Array<number>
    message?: string
    trace?: Array<TraceEvent>
  }): number => {
    if (!config.recordTree || tree.value.length >= config.maxTreeNodes) return -1
    const id = tree.value.length
    tree.value.push(JSON.stringify({ id, ...node }))
    return id
  }

  const statChild = (parent: number, decision: number): number => {
    if (parent < 0) return -1
    const key = `${parent}:${decision}`
    const existing = statChildren.value[key]
    if (existing !== undefined) return existing
    const id = stats.value.length / STAT_STRIDE
    if (id >= config.maxStatNodes) {
      statOverflow.value = true
      return -1
    }
    stats.value.push(parent, decision, 0, 0, 0, 0)
    statChildren.value[key] = id
    return id
  }

  const rollup = (ancestors: Array<number>, column: number, failPath: Array<number> | null) => {
    for (const id of ancestors) {
      if (id < 0) continue
      const slot = id * STAT_STRIDE + column
      stats.value[slot] = (stats.value[slot] ?? 0) + 1
      if (failPath !== null && statFailPaths.value[String(id)] === undefined) {
        statFailPaths.value[String(id)] = JSON.stringify(failPath)
      }
    }
  }

  const rootNodeId = addTreeNode({
    parentId: null,
    kind: "root",
    edgeLabel: "",
    label: "start",
    depth: 0,
    decisions: [],
  })

  const countFork = (kind: ForkKind) => {
    metrics.value.branches++
    if (kind === "choice") metrics.value.choiceForks++
    else metrics.value.scheduleForks++
  }

  const skippedAfterStop = () => {
    if (capped.value) addReason("maxCounterexamples")
  }

  const resumeFork = (k: Continuation<number, void>, kind: ForkKind, optionCount: number, index: number) => {
    metrics.value.continuationsResumed++
    if (optionCount > 1 && !(replay !== null && kind === "async")) metrics.value.worldsForked++
    k.resume(index)
  }

  const expand = (item: QueuedBranch) => {
    for (let i = 0; i < item.optionCount; i++) {
      if (stopped.value) {
        skippedAfterStop()
        break
      }
      if (i > 0) {
        if (metrics.value.branches >= config.maxBranches) {
          addReason("maxBranches")
          rollup(item.ancestors, STAT_TRUNC, null)
          break
        }
        countFork(item.kind)
      }
      resumeFork(item.continuation, item.kind, item.optionCount, i)
    }
  }

  Fx.use(
    Fx.handler(Search, {
      return(): void {},
      branch(request, k): void {
        metrics.value.continuationsCaptured++
        const { kind, optionCount, replayCursor, depth, parentNodeId, ancestors, path } = request
        if (replay !== null) {
          const next = replay[replayCursor]
          if (next === undefined || next < 0 || next >= optionCount) {
            throw new Error(`Invalid replay decision at index ${replayCursor}: got ${next} for ${optionCount} options`)
          }
          resumeFork(k, kind, optionCount, next)
          return
        }
        if (depth >= config.maxDepth) {
          addReason("maxDepth")
          rollup(ancestors, STAT_TRUNC, null)
          addTreeNode({
            parentId: parentNodeId,
            kind: "truncated",
            edgeLabel: "maxDepth",
            label: "depth limit",
            depth,
            decisions: path,
          })
          k.abort()
          return
        }
        if (depth < prefix.length) {
          resumeFork(k, kind, optionCount, Math.max(0, Math.min(optionCount - 1, prefix[depth] ?? 0)))
          return
        }
        const item: QueuedBranch = { continuation: k, optionCount, kind, ancestors, parentNodeId, path }
        if (config.strategy === "bfs") queue.value.push(item)
        else expand(item)
      },
      prune(k): void {
        metrics.value.continuationsCaptured++
        k.abort()
      },
    }),
  ).run(() => {
    const ancestors: Array<number> = [0]
    let statId = 0
    let nodeId = rootNodeId

    runModel(Search, loadModel, {
      observe: true,
      actor: (name) => {
        if (!actors.value.includes(name)) actors.value.push(name)
      },
      captured: () => {
        metrics.value.continuationsCaptured++
      },
      resumed: () => {
        metrics.value.continuationsResumed++
      },
      worldForked: () => {
        metrics.value.worldsForked++
      },
      asyncCounted: (captured, resumed, worlds) => {
        metrics.value.continuationsCaptured += captured
        metrics.value.continuationsResumed += resumed
        metrics.value.worldsForked += worlds
      },
      fork: (request, session) => {
        const chosen = Search.branch({
          kind: request.kind,
          optionCount: request.optionCount,
          replayCursor: session.decisions.length,
          depth: session.branchPath.length,
          parentNodeId: nodeId,
          ancestors: ancestors.slice(),
          path: session.decisions.slice(),
        })
        statId = statChild(statId, chosen)
        if (statId >= 0) ancestors.push(statId)
        return chosen
      },
      forked: (kind, edgeLabel, label, session) => {
        const child = addTreeNode({
          parentId: nodeId,
          kind: kind === "choice" ? "choice" : "schedule",
          edgeLabel,
          label,
          depth: session.branchPath.length,
          decisions: session.decisions.slice(),
        })
        if (child >= 0) nodeId = child
      },
      depthChanged: (session) => {
        if (session.branchPath.length > metrics.value.maxDepthReached) {
          metrics.value.maxDepthReached = session.branchPath.length
        }
      },
      ...(replay === null
        ? {}
        : {
            replayAsync: (session: Session) => {
              const offset = session.decisions.length
              const length = replay[offset + 1]
              if (length === undefined || length > replay.length - offset - 2) {
                throw new Error("Invalid async replay schedule")
              }
              return replay.slice(offset + 2, offset + 2 + length)
            },
          }),
      asyncTruncated: () => addReason("maxBranches"),
      fail: (message, session) => {
        if (replay !== null && session.decisions.length !== replay.length) {
          throw new Error(
            `Assertion failed at decision ${session.decisions.length}, expected replay length ${replay.length}`,
          )
        }
        const branchPath = session.branchPath.slice()
        rollup(ancestors, STAT_FAIL, branchPath)
        const key = JSON.stringify([session.decisions, message])
        if (failureKeys.value[key] === undefined) {
          failureKeys.value[key] = true
          failures.value.push(
            JSON.stringify({
              message,
              depth: branchPath.length,
              decisions: session.decisions.slice(),
              branchPath,
              actors: session.actors.slice(),
              trace: session.trace,
            }),
          )
        }
        addTreeNode({
          parentId: nodeId,
          kind: "fail",
          edgeLabel: "assert failed",
          label: message,
          depth: session.branchPath.length,
          decisions: session.decisions.slice(),
          message,
          trace: session.trace.slice(),
        })
        if (!config.findAll || failures.value.length >= config.maxCounterexamples) {
          stopped.value = true
          if (config.findAll) capped.value = true
        }
      },
      prune: (session) => {
        metrics.value.assumptionsPruned++
        rollup(ancestors, STAT_PRUNED, null)
        addTreeNode({
          parentId: nodeId,
          kind: "pruned",
          edgeLabel: "assume(false)",
          label: "pruned",
          depth: session.branchPath.length,
          decisions: session.decisions.slice(),
        })
      },
      pass: (session) => {
        if (replay !== null && session.decisions.length !== replay.length) {
          throw new Error(`Unused replay decisions: consumed ${session.decisions.length} of ${replay.length}`)
        }
        metrics.value.completed++
        if (firstPass.value === null) firstPass.value = JSON.stringify(session.branchPath)
        rollup(ancestors, STAT_PASS, null)
        addTreeNode({
          parentId: nodeId,
          kind: "pass",
          edgeLabel: "done",
          label: "ok",
          depth: session.branchPath.length,
          decisions: session.decisions.slice(),
          trace: session.trace.slice(),
        })
      },
    })
  })

  while (queue.value.length > 0 && !stopped.value) {
    const layer = queue.value
    queue.value = []
    for (let head = 0; head < layer.length; head++) {
      if (stopped.value) {
        skippedAfterStop()
        break
      }
      const item = layer[head]
      layer[head] = null
      if (item === null || item === undefined) continue
      expand(item)
    }
  }
  if (stopped.value && queue.value.length > 0) skippedAfterStop()

  if (replay !== null && failures.value.length === 0 && reasons.value.length === 0) {
    throw new Error("Replay completed without reproducing an assertion failure")
  }

  const failPaths: Record<string, Array<number>> = {}
  for (const id of Object.keys(statFailPaths.value)) {
    const raw = statFailPaths.value[id]
    if (raw !== undefined) failPaths[id] = JSON.parse(raw)
  }

  return {
    reasons: reasons.value,
    actors: actors.value,
    metrics: metrics.value,
    counterexamples: failures.value.map((json) => JSON.parse(json)),
    firstPassBranchPath: firstPass.value === null ? null : JSON.parse(firstPass.value),
    stats: stats.value,
    statFailPaths: failPaths,
    statOverflow: statOverflow.value,
    tree: config.recordTree ? tree.value.map((json) => JSON.parse(json)) : null,
  }
}
