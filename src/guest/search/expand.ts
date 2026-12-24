import type { Continuation, FxGlobal } from "forkscript/effect"

import { defineSearchEffect } from "./effects.ts"
import { discardBranch, runModel, type SearchGuard, sliceBounds, withSearchGuard } from "./kernel.ts"
import type { ExpandConfig, Session } from "./types.ts"

declare const Fx: FxGlobal

/**
 * Expands the tree below one prefix breadth first: each fork's options become child nodes (labels only, not yet
 * explored), and leaves record their outcome. Stops expanding new forks once `maxNodes` nodes exist; the prefix's own
 * fork always expands.
 */
export function expandPrefix(config: ExpandConfig, loadModel: () => unknown) {
  return withSearchGuard((guard) => runExpandPrefix(config, loadModel, guard))
}

function runExpandPrefix(config: ExpandConfig, loadModel: () => unknown, guard: SearchGuard) {
  const Search = defineSearchEffect()
  const { bounds, asyncTruncated } = sliceBounds()
  const prefix = config.prefix
  const order = Fx.shared<Array<string>>([])
  const nodes = Fx.shared<Record<string, string>>({})
  const queue = Fx.shared<Array<{ continuation: Continuation<number, void>; optionCount: number } | null>>([])

  const upsert = (branchPath: Array<number>, patch: Record<string, unknown>) => {
    const key = branchPath.join(",")
    const existing = nodes.value[key]
    const node =
      existing === undefined
        ? {
            key,
            parentKey: branchPath.length > 0 ? branchPath.slice(0, -1).join(",") : null,
            branchPath: branchPath.slice(),
            depth: branchPath.length,
            kind: "pending",
            edgeLabel: "",
            prompt: "",
            actor: null,
            isTrue: false,
            isFalse: false,
            message: "",
            childrenCount: 0,
            expanded: false,
            ...patch,
          }
        : { ...JSON.parse(existing), ...patch }
    if (existing === undefined) order.value.push(key)
    nodes.value[key] = JSON.stringify(node)
  }

  const leaf = (session: Session, patch: Record<string, unknown>) => {
    guard.pathIndex(prefix, session.branchPath.length)
    upsert(session.branchPath, { ...patch, expanded: true })
  }

  Fx.use(
    Fx.handler(Search, {
      return(): void {},
      branch(request, k): void {
        const { optionCount, depth } = request
        if (depth < prefix.length) {
          k.resume(guard.pathIndex(prefix, depth, request))
          return
        }
        queue.value.push({ continuation: k, optionCount })
      },
      prune(k): void {
        discardBranch(k, guard)
      },
    }),
  ).run(() => {
    runModel(Search, loadModel, guard, {
      maxBranches: config.maxBranches,
      asyncTruncated,
      microtaskOrder: config.microtaskOrder,
      observe: false,
      fork: (request, session) => {
        const branchPath = session.branchPath
        const depth = branchPath.length
        const cutoff = request.maxAsyncBranches === undefined ? {} : { maxAsyncBranches: request.maxAsyncBranches }
        if (depth >= config.maxDepth) {
          upsert(branchPath, {
            ...cutoff,
            kind: "truncated",
            prompt: request.prompt,
            childrenCount: request.optionCount,
            message: `Reached maxDepth=${config.maxDepth} (raise maxDepth or --max-depth)`,
          })
          return null
        }
        if (depth >= prefix.length) {
          upsert(branchPath, { ...cutoff, kind: request.kind, prompt: request.prompt, childrenCount: request.optionCount })
          if (depth > prefix.length && order.value.length >= config.maxNodes) return null
          upsert(branchPath, { expanded: true })
          for (const option of request.describe()) {
            upsert([...branchPath, option.index], {
              edgeLabel: option.label,
              actor: option.actor,
              isTrue: option.isTrue,
              isFalse: option.isFalse,
            })
          }
        }
        return guard.perform(Search.branch, {
          kind: request.kind,
          optionCount: request.optionCount,
          replayCursor: 0,
          depth,
          statId: -1,
        })
      },
      fail: (message, session) => leaf(session, { kind: "fail", message }),
      prune: (session) => leaf(session, { kind: "pruned", message: "Pruned by assume(false)" }),
      pass: (session) => leaf(session, { kind: "pass", message: "All assertions passed on this branch." }),
    })
  })

  while (queue.value.length > 0) {
    const layer = queue.value
    queue.value = []
    for (let head = 0; head < layer.length; head++) {
      const item = layer[head]
      layer[head] = null
      if (item === null || item === undefined) continue
      for (let i = 0; i < item.optionCount; i++) item.continuation.resume(i)
    }
  }

  return { nodes: order.value.map((key) => JSON.parse(nodes.value[key] ?? "null")), bounds: bounds.value }
}
