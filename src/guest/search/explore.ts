import type { Continuation, FxGlobal } from "forkscript/effect"

import { defineSearchEffect } from "./effects.ts"
import { discardBranch, runModel, type SearchGuard, withSearchGuard } from "./kernel.ts"
import type { ExploreConfig, ForkKind, QueuedBranch, Session, TraceEvent } from "./types.ts"

declare const Fx: FxGlobal

/**
 * The default hybrid explores shallow layers breadth first, then drains deeper subtrees depth first.
 * Unlike restarting from the root at each depth, this visits each prefix once and counts it once.
 *
 * Rolls branch outcomes up into per-prefix stat nodes (`[parentId, decision, pass, fail, pruned, trunc]`, flat), up to
 * `maxStatNodes`, so the host can show outcome counts for any prefix without recording the tree. `prefix` roots the
 * search at a branch path; `replayDecisions` replays one branch exactly.
 */
export function explore(config: ExploreConfig, loadModel: () => unknown) {
  return withSearchGuard((guard) => runExplore(config, loadModel, guard))
}

function runExplore(config: ExploreConfig, loadModel: () => unknown, guard: SearchGuard) {
  const Search = defineSearchEffect()
  const replay = config.replayDecisions
  const prefix = config.prefix

  const validateTerminal = (session: Session, failed = false) => {
    guard.pathIndex(prefix, session.branchPath.length)
    const consumed = session.decisions.length
    if (replay !== null && consumed !== replay.length) {
      guard.fatal(failed
        ? `Assertion failed at decision ${consumed}, expected replay length ${replay.length}`
        : `Unused replay decisions: consumed ${consumed} of ${replay.length}`)
    }
  }

  const coverage = Fx.shared({ fifo: false, adversarial: false, deterministic: 0 })
  const metrics = Fx.shared({
    branches: 1,
    completed: 0,
    assumptionsPruned: 0,
    dedupPruned: 0,
    statesVisited: 0,
    unknownSiteSkips: 0,
    unsafeStateSkips: 0,
    scheduleForks: 0,
    choiceForks: 0,
    maxDepthReached: 0,
    continuationsCaptured: 0,
    continuationsResumed: 0,
    worldsForked: 0,
  })
  // Store only immutable keys and depths outside rewindable worlds. A shorter path can still
  // reach a failure beyond the previous path's depth budget, so it must reopen the state.
  const visitedDepth = Fx.shared<Record<string, number>>({})
  const bounds = Fx.shared<Array<{ name: string; limit: number; raiseWith: string }>>([])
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
  const treeOverflow = Fx.shared(false)
  const statOverflow = Fx.shared(false)
  const queue = Fx.shared<Array<QueuedBranch | null>>([])

  const SHALLOW_DEPTH = 6
  const MAX_LAYER_WIDTH = 512
  const STAT_STRIDE = 6
  const STAT_PASS = 2
  const STAT_FAIL = 3
  const STAT_PRUNED = 4
  const STAT_TRUNC = 5

  const addReason = (name: string, limit: number, raiseWith: string) => {
    if (!reasons.value.includes(name)) reasons.value.push(name)
    if (!bounds.value.some((b) => b.name === name && b.limit === limit && b.raiseWith === raiseWith)) {
      bounds.value.push({ name, limit, raiseWith })
    }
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
    if (!config.recordTree) return -1
    if (tree.value.length >= config.maxTreeNodes) {
      treeOverflow.value = true
      return -1
    }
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

  // Charge only the closest recorded prefix on the hot path. Every child has a
  // greater ID than its parent, so one reverse scan can total all outcomes.
  // Record first failures immediately to preserve search order, even under BFS.
  const countOutcome = (id: number, column: number, failPath: Array<number> | null) => {
    const slot = id * STAT_STRIDE + column
    stats.value[slot] = (stats.value[slot] ?? 0) + 1
    if (failPath === null) return
    const encoded = JSON.stringify(failPath)
    while (id >= 0 && statFailPaths.value[String(id)] === undefined) {
      statFailPaths.value[String(id)] = encoded
      id = stats.value[id * STAT_STRIDE] ?? -1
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
    if (capped.value) addReason("maxCounterexamples", config.maxCounterexamples, "--max-counterexamples")
  }

  const resumeFork = (k: Continuation<number, void>, optionCount: number, index: number) => {
    metrics.value.continuationsResumed++
    if (optionCount > 1) metrics.value.worldsForked++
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
          addReason("maxBranches", config.maxBranches, "--max-branches")
          countOutcome(item.statId, STAT_TRUNC, null)
          break
        }
        countFork(item.kind)
      }
      resumeFork(item.continuation, item.optionCount, i)
    }
  }

  Fx.use(
    Fx.handler(Search, {
      return(): void {},
      branch(request, k): void {
        metrics.value.continuationsCaptured++
        const { kind, optionCount, replayCursor, depth, statId } = request
        if (replay !== null) {
          const next = replay[replayCursor]
          if (next === undefined || !Number.isSafeInteger(next) || next < 0 || next >= optionCount) {
            return guard.fatal(`Invalid replay decision at index ${replayCursor}: got ${next} for ${optionCount} options`)
          }
          resumeFork(k, optionCount, next)
          return
        }
        if (depth < prefix.length) {
          resumeFork(k, optionCount, guard.pathIndex(prefix, depth, request))
          return
        }
        const item: QueuedBranch = { continuation: k, optionCount, kind, statId }
        // Bound both the layer depth and width. A wide choice must never retain an
        // unbounded number of suspended worlds while waiting for the next layer.
        if (
          config.strategy === "bfs" ||
          (config.strategy === "hybrid" && depth <= SHALLOW_DEPTH && queue.value.length < MAX_LAYER_WIDTH)
        ) {
          queue.value.push(item)
        } else expand(item)
      },
      prune(k): void {
        metrics.value.continuationsCaptured++
        discardBranch(k, guard)
      },
    }),
  ).run(() => {
    let recordedId = 0
    let statId = 0
    let nodeId = rootNodeId

    runModel(Search, loadModel, guard, {
      observe: true,
      asyncCoverage: (order, deterministic) => {
        coverage.value[order] = true
        if (deterministic) coverage.value.deterministic++
      },
      maxBranches: config.maxBranches,
      microtaskOrder: config.microtaskOrder,
      ...(replay === null
        ? {
            skipped: (unknownSite: boolean) => {
              if (unknownSite) metrics.value.unknownSiteSkips++
              else metrics.value.unsafeStateSkips++
            },
            visit: (key: string, session: Session) => {
              const depth = session.branchPath.length
              if (depth < prefix.length) return false
              const previous = visitedDepth.value[key]
              if (previous !== undefined && previous <= depth) {
                metrics.value.dedupPruned++
                countOutcome(recordedId, STAT_PRUNED, null)
                addTreeNode({
                  parentId: nodeId,
                  kind: "pruned",
                  edgeLabel: "duplicate",
                  label: "already visited",
                  depth,
                  decisions: session.decisions.slice(),
                })
                return true
              }
              if (previous === undefined) metrics.value.statesVisited++
              visitedDepth.value[key] = depth
              return false
            },
          }
        : {}),
      actor: (name) => {
        if (!actors.value.includes(name)) actors.value.push(name)
      },
      captured: () => {
        metrics.value.continuationsCaptured++
      },
      resumed: () => {
        metrics.value.continuationsResumed++
      },
      asyncCounted: (captured, resumed, worlds) => {
        metrics.value.continuationsCaptured += captured
        metrics.value.continuationsResumed += resumed
        metrics.value.worldsForked += worlds
      },
      fork: (request, session) => {
        if (replay === null && session.branchPath.length >= config.maxDepth) {
          addReason("maxDepth", config.maxDepth, "--max-depth")
          countOutcome(recordedId, STAT_TRUNC, null)
          addTreeNode({
            parentId: nodeId,
            kind: "truncated",
            edgeLabel: "maxDepth",
            label: "depth limit",
            depth: session.branchPath.length,
            decisions: config.recordTree ? session.decisions.slice() : [],
          })
          return null
        }
        // Direct replay has already dispatched exactly one async leaf. Its recorded
        // ordinal identifies the prefix but is not an index into that single result.
        const chosen = replay !== null && request.kind === "async"
          ? replay[session.decisions.length] as number
          : guard.perform(Search.branch, {
              kind: request.kind,
              optionCount: request.optionCount,
              replayCursor: session.decisions.length,
              depth: session.branchPath.length,
              statId: recordedId,
            })
        statId = statChild(statId, chosen)
        if (statId >= 0) recordedId = statId
        return chosen
      },
      forked: (kind, edgeLabel, label, session) => {
        if (!config.recordTree) return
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
              const index = replay[offset]
              const length = replay[offset + 1]
              const start = offset + 2
              if (index === undefined || !Number.isSafeInteger(index) || index < 0 ||
                  length === undefined || !Number.isSafeInteger(length) || length < 0 || length > replay.length - start) {
                return guard.fatal("Invalid async replay schedule")
              }
              const fifoTasks = length > 1 && replay[start] === index + 1
              return { index, fifoTasks, schedule: replay.slice(start + (fifoTasks ? 1 : 0), start + length) }
            },
          }),
      asyncTruncated: (limit, overridden) => {
        countOutcome(recordedId, STAT_TRUNC, null)
        addReason(
          "maxAsyncBranches",
          limit,
          overridden ? "exploreAsync(fn, verdict, { maxBranches })" : "--max-branches",
        )
      },
      fail: (message, session, exceptionStack) => {
        validateTerminal(session, true)
        const branchPath = session.branchPath.slice()
        countOutcome(recordedId, STAT_FAIL, branchPath)
        const key = JSON.stringify([session.decisions, message])
        if (failureKeys.value[key] === undefined) {
          failureKeys.value[key] = true
          failures.value.push(
            JSON.stringify({
              message,
              ...(exceptionStack === undefined ? {} : { exceptionStack }),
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
          edgeLabel: exceptionStack === undefined ? "assert failed" : "uncaught exception",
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
        validateTerminal(session)
        metrics.value.assumptionsPruned++
        countOutcome(recordedId, STAT_PRUNED, null)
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
        validateTerminal(session)
        metrics.value.completed++
        if (firstPass.value === null) firstPass.value = JSON.stringify(session.branchPath)
        countOutcome(recordedId, STAT_PASS, null)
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
    return guard.fatal("Replay completed without reproducing an assertion failure")
  }

  const rows = stats.value
  for (let offset = rows.length - STAT_STRIDE; offset > 0; offset -= STAT_STRIDE) {
    const parent = (rows[offset] ?? 0) * STAT_STRIDE
    for (let column = STAT_PASS; column <= STAT_TRUNC; column++) {
      rows[parent + column] = (rows[parent + column] ?? 0) + (rows[offset + column] ?? 0)
    }
  }

  const failPaths: Record<string, Array<number>> = {}
  for (const id of Object.keys(statFailPaths.value)) {
    const raw = statFailPaths.value[id]
    if (raw !== undefined) failPaths[id] = JSON.parse(raw)
  }

  return {
    ...(coverage.value.fifo || coverage.value.adversarial ? {
      microtaskOrder: coverage.value.fifo && coverage.value.adversarial ? "mixed" : coverage.value.fifo ? "fifo" : "adversarial",
      deterministicFifoRegions: coverage.value.deterministic,
    } : {}),
    reasons: reasons.value,
    bounds: bounds.value,
    actors: actors.value,
    metrics: metrics.value,
    counterexamples: failures.value.map((json) => JSON.parse(json)),
    firstPassBranchPath: firstPass.value === null ? null : JSON.parse(firstPass.value),
    stats: stats.value,
    statFailPaths: failPaths,
    statOverflow: statOverflow.value,
    treeOverflow: treeOverflow.value,
    tree: config.recordTree ? tree.value.map((json) => JSON.parse(json)) : null,
  }
}
