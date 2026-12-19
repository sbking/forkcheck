import type { CheckAPI } from "forkcheck"

export default function optimisticUi(check: CheckAPI) {
  const FIRST_QUERY = "fork"
  const SECOND_QUERY = "forkscript"

  let inputQuery = ""
  let displayedFor = ""
  let latestRequestId = 0

  check.watch(() => ({ inputQuery, displayedFor }))

  function startSearch(actor: string, query: string) {
    inputQuery = query
    const requestId = ++latestRequestId
    check.step("user", `types "${query}"`)

    check.spawn(actor, () => {
      check.yield(`fetch("${query}") in flight`, { query, requestId })
      if (check.maybe(`"${query}" delayed on network`)) {
        check.yield(`"${query}" delayed`, { query, requestId })
      }

      if (requestId !== latestRequestId) {
        check.step("ui", `ignores stale "${query}"`, { requestId })
        return
      }
      displayedFor = query
      check.step("ui", `renders results for "${query}"`, { requestId })
    })
  }

  startSearch("req1", FIRST_QUERY)
  startSearch("req2", SECOND_QUERY)
  check.join()

  check.assert(
    displayedFor === inputQuery,
    `Stale UI: showing "${displayedFor}" for input "${inputQuery}"`,
  )
}
