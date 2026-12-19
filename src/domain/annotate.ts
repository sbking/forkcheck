import { absurd, Array as Arr, Effect, Equal, Option, Order, pipe, Schema } from "effect"

import { GuestProtocolError } from "./errors/guest-protocol-error.ts"
import type { BranchPath } from "./model.ts"
import type { StatNode } from "./result.ts"
import { EncodedTreeJson } from "./trace.ts"
import type {
  ActorFrame,
  ActorLocal,
  EncodedTree,
  GuestActorFrame,
  GuestCounterexample,
  GuestSnapshot,
  GuestSpineData,
  GuestTraceEvent,
  PrefixStat,
  PrefixStats,
  SnapshotDiff,
  SpineData,
  SpineStep,
  TraceEvent,
} from "./trace.ts"

export const formatEncodedValue = (tree: EncodedTree): string => {
  switch (tree[0]) {
    case "object": {
      return `{${tree[1].map(([key, value]) => `${JSON.stringify(key)}: ${formatEncodedValue(value)}`).join(", ")}}`
    }

    case "array": {
      return `[${tree[1].map(formatEncodedValue).join(", ")}]`
    }

    case "set": {
      return `Set{${tree[1].map(formatEncodedValue).join(", ")}}`
    }

    case "map": {
      return `Map{${tree[1].map(([key, value]) => `${formatEncodedValue(key)} => ${formatEncodedValue(value)}`).join(", ")}}`
    }

    case "string": {
      return JSON.stringify(tree[1])
    }

    case "bigint": {
      return `${tree[1]}n`
    }

    case "number": {
      return tree[1]
    }

    case "boolean": {
      return String(tree[1])
    }

    case "opaque": {
      return `<${tree[1]}>`
    }

    case "null":
    case "undefined":
    case "hole": {
      return tree[0]
    }

    default: {
      return absurd(tree)
    }
  }
}

const decodeTree = (operation: string) => (json: string) =>
  Schema.decodeEffect(EncodedTreeJson)(json).pipe(
    Effect.mapError((invalid) => new GuestProtocolError({ operation, message: invalid.message }))
  )

const formatJson = (operation: string) => (json: string) => Effect.map(decodeTree(operation)(json), formatEncodedValue)

export type SnapshotFieldChange = "initial" | "unchanged" | "added" | "removed" | "changed"

export interface SnapshotField {
  readonly key: string
  readonly change: SnapshotFieldChange
  readonly before: Option.Option<EncodedTree>
  readonly after: Option.Option<EncodedTree>
}

const isObjectTree = (tree: EncodedTree): tree is Extract<EncodedTree, readonly ["object", unknown]> =>
  tree[0] === "object"

const namedFieldsOf = (tree: EncodedTree): readonly (readonly [string, EncodedTree])[] =>
  isObjectTree(tree) ? tree[1] : [["value", tree]]

export const formatSnapshotValue = (value: Option.Option<EncodedTree>): string =>
  Option.match(value, { onNone: () => "∅", onSome: formatEncodedValue })

const fieldChange = (before: Option.Option<EncodedTree>, after: Option.Option<EncodedTree>): SnapshotFieldChange => {
  if (Option.isNone(before)) {
    return "added"
  }

  if (Option.isNone(after)) {
    return "removed"
  }

  return Equal.equals(before, after) ? "unchanged" : "changed"
}

export const compareSnapshotFields = (previous: Option.Option<EncodedTree>, current: EncodedTree): SnapshotField[] => {
  if (Option.isNone(previous)) {
    return namedFieldsOf(current).map(([key, value]) => ({
      key,
      change: "initial",
      before: Option.none(),
      after: Option.some(value),
    }))
  }

  const before = previous.value

  if (!isObjectTree(before) || !isObjectTree(current)) {
    return [
      {
        key: "value",
        change: Equal.equals(before, current) ? "unchanged" : "changed",
        before: previous,
        after: Option.some(current),
      },
    ]
  }

  const beforeFields = new Map(before[1])
  const afterFields = new Map(current[1])
  const keys = Arr.sort(Arr.dedupe([...beforeFields.keys(), ...afterFields.keys()]), Order.String)

  return keys.map((key): SnapshotField => {
    const left = Option.fromUndefinedOr(beforeFields.get(key))
    const right = Option.fromUndefinedOr(afterFields.get(key))

    return { key, change: fieldChange(left, right), before: left, after: right }
  })
}

export const diffSnapshots = (previous: Option.Option<EncodedTree>, current: EncodedTree): string[] => {
  if (Option.isNone(previous)) {
    return [`initial: ${formatEncodedValue(current)}`]
  }

  const whole = !isObjectTree(previous.value) || !isObjectTree(current)

  return Arr.flatMap(compareSnapshotFields(previous, current), (field) => {
    if (field.change === "unchanged") {
      return []
    }

    const change = `${formatSnapshotValue(field.before)} → ${formatSnapshotValue(field.after)}`

    return [whole ? change : `${field.key}: ${change}`]
  })
}

const makeSnapshotDiffer = (operation: string) => {
  let previous = Option.none<EncodedTree>()

  return (snapshot: GuestSnapshot) =>
    Effect.map(decodeTree(operation)(snapshot.canonical), (current): SnapshotDiff => {
      const diffs = diffSnapshots(previous, current)
      previous = Option.some(current)

      return { canonical: snapshot.canonical, diffs }
    })
}

export const decodeLocals = (tree: EncodedTree): ActorLocal[] =>
  namedFieldsOf(tree).map(([name, value]) => ({ name, value: formatEncodedValue(value), tree: value }))

const makeFrameDecoder = (operation: string) => {
  const localsByText = new Map<string, readonly ActorLocal[]>()

  return Effect.fnUntraced(function* decodeFrameLocals(frames: readonly GuestActorFrame[]) {
    const decoded: ActorFrame[] = []

    for (const { locals, ...frame } of frames) {
      if (locals === undefined) {
        decoded.push(frame)
        continue
      }

      let named = localsByText.get(locals)

      if (named === undefined) {
        named = decodeLocals(yield* decodeTree(operation)(locals))
        localsByText.set(locals, named)
      }

      decoded.push({ ...frame, locals: named })
    }

    return decoded
  })
}

const makeEventAnnotator = (operation: string) => {
  const format = formatJson(operation)
  const diff = makeSnapshotDiffer(operation)
  const decodeFrames = makeFrameDecoder(operation)

  const locate = <Event extends object>(event: Event, frames: readonly GuestActorFrame[] | undefined) =>
    frames === undefined
      ? Effect.succeed(event)
      : Effect.map(decodeFrames(frames), (decoded) => ({ ...event, frames: decoded }))

  return Effect.fnUntraced(function* annotateEvent(event: GuestTraceEvent) {
    switch (event.kind) {
      case "choice":
      case "async": {
        const { frames, ...rest } = event
        const located = yield* locate(rest, frames)

        return { ...located, value: yield* format(event.value) } satisfies TraceEvent
      }

      case "schedule": {
        const { frames, ...rest } = event

        return (yield* locate(rest, frames)) satisfies TraceEvent
      }

      case "step": {
        const { detail, frames, snapshot, ...rest } = event
        const located = yield* locate(rest, frames)
        const detailed = detail === undefined ? located : { ...located, detail: yield* format(detail) }

        return (
          snapshot === undefined ? detailed : { ...detailed, snapshot: yield* diff(snapshot) }
        ) satisfies TraceEvent
      }

      case "assert": {
        const { frames, snapshot, ...rest } = event
        const located = yield* locate(rest, frames)

        return (snapshot === undefined ? located : { ...located, snapshot: yield* diff(snapshot) }) satisfies TraceEvent
      }

      default: {
        return absurd<TraceEvent>(event)
      }
    }
  })
}

export const annotateTrace = (
  events: readonly GuestTraceEvent[],
  operation: string
): Effect.Effect<TraceEvent[], GuestProtocolError> =>
  Effect.suspend(() => pipe(events, Effect.forEach(makeEventAnnotator(operation))))

export const annotateCounterexample = Effect.fnUntraced(function* annotateCounterexample(
  failure: GuestCounterexample,
  operation: string
) {
  return { ...failure, trace: yield* annotateTrace(failure.trace, operation) }
})

export const annotateSpine = Effect.fnUntraced(function* annotateSpine(spine: GuestSpineData) {
  const operation = "inspectPath"
  const trace = yield* annotateTrace(spine.trace, operation)

  const resolveStep = (index: number) => {
    const event = trace[index]

    return event?.kind === "step"
      ? Effect.succeed<SpineStep>(event)
      : Effect.fail(new GuestProtocolError({ operation, message: `Trace entry ${index} is not a step` }))
  }

  const resolveSteps = (indices: readonly number[]) => pipe(indices, Effect.forEach(resolveStep))
  const diff = makeSnapshotDiffer(operation)

  const annotateFork = Effect.fnUntraced(function* annotateFork(fork: GuestSpineData["spine"][number]) {
    const { snapshotBefore, stepsBefore, ...rest } = fork
    const resolved = { ...rest, stepsBefore: yield* resolveSteps(stepsBefore) }

    return snapshotBefore === undefined ? resolved : { ...resolved, snapshotBefore: yield* diff(snapshotBefore) }
  })

  const forks = yield* pipe(spine.spine, Effect.forEach(annotateFork))
  const { snapshot, stepsBefore, ...ending } = spine.terminal
  const resolvedEnding = { ...ending, stepsBefore: yield* resolveSteps(stepsBefore) }

  return {
    actors: spine.actors,
    spine: forks,
    terminal: snapshot === undefined ? resolvedEnding : { ...resolvedEnding, snapshot: yield* diff(snapshot) },
    trace,
  } satisfies SpineData
})

const childPrefixKey = (parentKey: string, decision: number): string =>
  parentKey === "" ? String(decision) : `${parentKey},${decision}`

export const buildPrefixStats = (
  nodes: readonly StatNode[],
  failPaths: Readonly<Record<string, BranchPath>>
): PrefixStats => {
  const keys: string[] = []
  const prefixStats: Record<string, PrefixStat> = {}

  for (const [id, { decision, fail, parentId, pass, pruned, trunc }] of nodes.entries()) {
    const parentKey = id === 0 ? undefined : keys[parentId]
    const key = parentKey === undefined ? "" : childPrefixKey(parentKey, decision)
    keys.push(key)
    prefixStats[key] = { pass, fail, pruned, trunc, failPath: failPaths[String(id)] ?? null }
  }

  return prefixStats
}
