import type { CheckAPI } from "forkcheck"

export default function cacheStampede(check: CheckAPI) {
  type Entry = { readonly value: string; readonly version: number }
  const INITIAL_ENTRY: Entry = { value: "v1", version: 1 }
  const UPDATED_ENTRY: Entry = { value: "v2", version: 2 }

  const store = {
    db: INITIAL_ENTRY,
    cache: null as Entry | null,
    minCacheVersion: 0,
  }

  check.watch(() => ({
    dbVersion: store.db.version,
    cacheVersion: store.cache?.version ?? null,
  }))

  check.spawn("reader", () => {
    if (store.cache !== null) return
    check.step("cache miss → queries DB")

    // Holds loaded v1 on its stack across check.yield()
    const loaded = { ...store.db }
    check.yield(`loaded ${loaded.value} from DB`, { loaded })

    if (loaded.version < store.minCacheVersion) {
      check.step(
        "cache",
        `rejects stale ${loaded.value} (min v${store.minCacheVersion})`,
      )
      return
    }
    store.cache = loaded
    check.step("cache", `populated with ${loaded.value}`)
  })

  check.spawn("writer", () => {
    check.yield()
    store.db = UPDATED_ENTRY
    check.step(`updated DB to ${UPDATED_ENTRY.value}`)

    check.yield()
    store.cache = null
    store.minCacheVersion = Math.max(
      store.minCacheVersion,
      store.db.version,
    )
    check.step("cache", "invalidated by writer")
  })

  check.join()

  check.assert(
    store.cache === null || store.cache.version === store.db.version,
    `Cache poisoned: serves stale ${store.cache?.value} while DB is ${store.db.value}`,
  )
}
