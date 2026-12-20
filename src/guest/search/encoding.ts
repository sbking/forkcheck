/** Encodes a guest value as a deterministic, type-tagged JSON tree (see `EncodedTree` on the host). */
export function encodeValue(value: unknown, seen: Set<unknown> = new Set(), strict = false): Array<unknown> {
  if (value === null) return ["null"]
  if (value === undefined) return ["undefined"]
  const kind = typeof value
  if (kind === "string" || kind === "boolean") return [kind, value]
  if (kind === "number") return ["number", Object.is(value, -0) ? "-0" : String(value)]
  if (kind === "bigint") return ["bigint", String(value)]
  if (strict && (kind !== "object" || seen.has(value))) throw new Error("State keys must be acyclic data")
  if (kind !== "object") return ["opaque", kind]
  if (seen.has(value)) return ["opaque", "cycle"]

  seen.add(value)
  const encodeChild = (item: unknown) => encodeValue(item, seen, strict)
  let encoded: Array<unknown>
  if (Array.isArray(value)) {
    const entries: Array<unknown> = []
    for (let i = 0; i < value.length; i++) {
      entries.push(Object.hasOwn(value, i) ? encodeChild(value[i]) : ["hole"])
    }
    encoded = ["array", entries]
  } else if (value instanceof Map) {
    encoded = ["map", Array.from(value.entries(), ([k, v]) => [encodeChild(k), encodeChild(v)])]
  } else if (value instanceof Set) {
    encoded = ["set", Array.from(value.values(), encodeChild)]
  } else {
    const record = value as Record<string, unknown> & { readonly constructor?: { readonly name?: string } }
    const proto: unknown = Object.getPrototypeOf(record)
    if (proto !== null && proto !== Object.prototype) {
      if (strict) throw new Error("Use plain data for state keys")
      encoded = ["opaque", record.constructor?.name ?? "object"]
    } else {
      encoded = [
        "object",
        Object.keys(record)
          .sort()
          .map((key) => [key, encodeChild(record[key])]),
      ]
    }
  }
  seen.delete(value)
  return encoded
}

export function safeEncodeJson(value: unknown): string {
  try {
    return JSON.stringify(encodeValue(value))
  } catch {
    return JSON.stringify(["opaque", typeof value])
  }
}

export function prettyOptionValue(value: unknown): string {
  return typeof value === "boolean" || typeof value === "number" || typeof value === "string"
    ? String(value)
    : safeEncodeJson(value)
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === null || proto === Object.prototype
}

export function isThenable(value: unknown): boolean {
  return typeof value === "object" && value !== null && "then" in value && typeof value.then === "function"
}

/**
 * Counts what `Fx.explorePromisesReport` did to find `schedules` (every outcome's microtask schedule): each
 * distinct schedule prefix an outcome extends was a schedule point, one captured continuation; and each distinct
 * one-index extension was one resume of it. ForkScript only makes a schedule point where several jobs are ready, so
 * every resume there forked a copy-on-write world, even when `maxBranches` kept a single schedule. An `async`
 * function with no schedule points captures nothing. Returns `[captured, resumed, worlds]`.
 */
export function scheduleTreeCounts(schedules: ReadonlyArray<ReadonlyArray<number>>): [number, number, number] {
  const points: Record<string, Array<number>> = {}
  const keys: Array<string> = []
  for (const schedule of schedules) {
    for (let depth = 0; depth < schedule.length; depth++) {
      const key = schedule.slice(0, depth).join(",")
      let resumed = points[key]
      if (resumed === undefined) {
        resumed = []
        points[key] = resumed
        keys.push(key)
      }
      const choice = schedule[depth]
      if (choice !== undefined && !resumed.includes(choice)) resumed.push(choice)
    }
  }
  let resumes = 0
  for (const key of keys) resumes += points[key]?.length ?? 0
  return [keys.length, resumes, resumes]
}
