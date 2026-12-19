import type { CheckAPI } from "forkcheck"

export default function tokenRefresh(check: CheckAPI) {
  const INITIAL_TOKEN = "rt-1"
  const REVOKED_TOKEN = "revoked"
  const INITIAL_VERSION = 1

  let serverValidToken = INITIAL_TOKEN
  let sessionRevoked = false
  let tokenVersion = INITIAL_VERSION
  let clientToken = INITIAL_TOKEN
  let refreshInFlight = false

  check.watch(() => ({ clientToken, serverValidToken, sessionRevoked }))

  function refreshOnServer(actor: string, presented: string): string {
    check.yield(`sends ${presented} to auth server`, { actor, presented })

    if (presented !== serverValidToken) {
      sessionRevoked = true
      check.step(
        "auth",
        `REUSE DETECTED (${presented} != ${serverValidToken}) → revokes session!`,
      )
      return REVOKED_TOKEN
    }

    const rotated = `rt-${++tokenVersion}`
    serverValidToken = rotated
    check.step("auth", `rotates ${presented} → ${rotated} for ${actor}`)
    return rotated
  }

  function spawnApiCall(actor: string) {
    check.spawn(actor, () => {
      check.step("receives 401 Unauthorized")

      if (refreshInFlight) {
        check.step("joins in-flight refresh")
        check.waitUntil(() => !refreshInFlight)
        check.step(`reuses rotated token ${clientToken}`)
        return
      }

      refreshInFlight = true
      const presented = clientToken
      const fresh = refreshOnServer(actor, presented)
      clientToken = fresh
      refreshInFlight = false
      check.step(`stores ${fresh}`)
    })
  }

  spawnApiCall("reqA")
  spawnApiCall("reqB")
  check.join()

  check.assert(
    !sessionRevoked,
    "Single-use refresh token reused; user session was revoked",
  )
  check.assert(
    clientToken === serverValidToken,
    `Client token ${clientToken} out of sync with ${serverValidToken}`,
  )
}
