// ForkScript prints the callee in "not a function" errors. Drop only the
// compiler's call-site hook, for both uncaught errors and recorded failures.
export function modelErrorMessage(message: string): string {
  return message
    .replace(/^TypeError: (\S+)\.__at\(\.\.\.\)\.(\w+ is not a function\.)(\n|$)/, "TypeError: $1.$2$3")
    .replace(/^TypeError: __forkcheckAt_*\d+\.call\(\.\.\.\)\.(\w+ is not a function\.)(\n|$)/, "TypeError: $1$2")
}

/** Shared primitive tags. In particular, JSON numbers alone lose -0, NaN and infinities. */
function primitive(value: unknown): Array<unknown> | null {
  if (value === null) return ["null"]
  if (value === undefined) return ["undefined"]
  const kind = typeof value
  if (kind === "string" || kind === "boolean") return [kind, value]
  if (kind === "number") return ["number", Object.is(value, -0) ? "-0" : String(value)]
  if (kind === "bigint") return ["bigint", String(value)]
  return null
}

/**
 * Keys describe a graph, unlike the deliberately lossy trace tree below. Assign
 * ids in traversal order, never by VM address. Negative ids mark active ancestors.
 * Array length and holes follow from the same descriptors as named properties.
 */
export function encodeKey(root: unknown, invalid: (message: string) => never, options?: readonly unknown[]): Array<unknown> | null {
  let encodingOptions = false
  const reject = (message: string): never => {
    if (encodingOptions) throw new Error(message)
    return invalid(message)
  }
  const ids = new Map<object, number>()
  const encode = (value: unknown): Array<unknown> => {
    const tag = primitive(value)
    if (tag !== null) return tag
    if (typeof value !== "object" || value === null) return reject("State keys must be acyclic data without functions or symbols")
    const previous = ids.get(value)
    if (previous !== undefined) return previous < 0 ? reject("State keys must be acyclic data") : ["ref", previous]
    const id = ids.size + 1
    ids.set(value, -id)

    const proto: unknown = Object.getPrototypeOf(value)
    let kind: string
    let contents: unknown = null
    if (Array.isArray(value)) {
      if (proto !== Array.prototype) return reject("Use plain arrays for state keys")
      kind = "array"
    } else if (proto === null) kind = "dictionary"
    else if (proto === Object.prototype) kind = "object"
    else if (proto === Map.prototype) {
      kind = "map"
      contents = Array.from(Map.prototype.entries.call(value), ([k, v]) => [encode(k), encode(v)])
    } else if (proto === Set.prototype) {
      kind = "set"
      contents = Array.from(Set.prototype.values.call(value), encode)
    } else return reject("Use plain data for state keys")

    const fields: Array<unknown> = []
    const field = (key: string | symbol) => {
      const d = Object.getOwnPropertyDescriptor(value, key)
      if (!d || !Object.hasOwn(d, "value")) return reject("State keys must be acyclic data without accessors")
      fields.push([typeof key === "string" ? key : ["symbol", String(key)], d.enumerable, d.writable, d.configurable, encode(d.value)])
    }
    for (const key of Object.getOwnPropertyNames(value)) field(key)
    for (const key of Object.getOwnPropertySymbols(value)) {
      // Only well-known symbols have a stable identity across branches.
      if (key !== Symbol.iterator && key !== Symbol.asyncIterator && key !== Symbol.toStringTag && key !== Symbol.toPrimitive) {
        return reject("State keys cannot contain unique symbol properties")
      }
      field(key)
    }
    ids.set(value, id)
    return [kind, Object.isExtensible(value), fields, contents]
  }
  try {
    const state = encode(root)
    if (!options) return state
    // Continue the same graph so an option shared with the projection is
    // distinct from an otherwise identical copy. Option values can be opaque
    // even when the user's key is valid. In that case just skip this visit.
    encodingOptions = true
    for (let i = 0; i < options.length; i++) if (!Object.hasOwn(options, i)) return null
    return [state, encode(options)]
  } catch {
    if (encodingOptions) return null
    // For example Object.create(Map.prototype) has no Map entries to read.
    return invalid("Could not encode state key. Use plain acyclic data.")
  }
}

/** Encode trace data without reading accessors, including a custom constructor or iterator. */
function encodeValue(value: unknown, seen: Set<unknown> = new Set()): Array<unknown> {
  const tag = primitive(value)
  if (tag !== null) return tag
  if (typeof value !== "object" || value === null) return ["opaque", typeof value]
  if (seen.has(value)) return ["opaque", "cycle"]

  seen.add(value)
  const encodeChild = (item: unknown) => encodeValue(item, seen)
  const field = (key: string | number) => {
    const d = Object.getOwnPropertyDescriptor(value, key)
    if (!d) return ["hole"]
    return Object.hasOwn(d, "value") ? encodeChild(d.value) : ["opaque", "accessor"]
  }
  let encoded: Array<unknown>
  const proto: unknown = Object.getPrototypeOf(value)
  if (Array.isArray(value)) {
    const entries: Array<unknown> = []
    for (let i = 0; i < value.length; i++) entries.push(field(i))
    encoded = ["array", entries]
  } else if (proto === Map.prototype) {
    encoded = ["map", Array.from(Map.prototype.entries.call(value), ([k, v]) => [encodeChild(k), encodeChild(v)])]
  } else if (proto === Set.prototype) {
    encoded = ["set", Array.from(Set.prototype.values.call(value), encodeChild)]
  } else if (proto === null || proto === Object.prototype) {
    encoded = ["object", Object.keys(value).sort().map((key) => [key, field(key)])]
  } else {
    const ctor = Object.getOwnPropertyDescriptor(proto, "constructor")?.value
    const name = typeof ctor === "function" ? Object.getOwnPropertyDescriptor(ctor, "name")?.value : undefined
    encoded = ["opaque", typeof name === "string" ? name : "object"]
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

export function prettyOptionValue(value: unknown, encoded?: string): string {
  return typeof value === "boolean" || typeof value === "number" || typeof value === "string"
    ? String(value)
    : encoded ?? safeEncodeJson(value)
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
  // ForkScript emits leaves in order, depth first. All previously visited ancestors of
  // this leaf are on the previous path. Their longest common prefix has already been
  // resumed, and the point where the paths diverge has already been captured.
  let captured = 0
  let resumed = 0
  let previous: ReadonlyArray<number> | undefined
  for (const schedule of schedules) {
    let shared = 0
    while (previous && shared < schedule.length && schedule[shared] === previous[shared]) shared++
    const fresh = schedule.length - shared
    resumed += fresh
    captured += previous && fresh > 0 ? fresh - 1 : fresh
    previous = schedule
  }
  return [captured, resumed, resumed]
}
