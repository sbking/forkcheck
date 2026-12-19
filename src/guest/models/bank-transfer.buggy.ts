import type { CheckAPI } from "forkcheck"

export default function bankTransfer(check: CheckAPI) {
  const INITIAL_CHECKING = 100
  const INITIAL_SAVINGS = 0
  const TRANSFER_AMOUNT = 30
  const DEPOSIT_AMOUNT = 20
  const EXPECTED_TOTAL =
    INITIAL_CHECKING + INITIAL_SAVINGS + DEPOSIT_AMOUNT

  check.exploreAsync(
    async () => {
      const accounts = {
        checking: INITIAL_CHECKING,
        savings: INITIAL_SAVINGS,
      }

      async function transfer() {
        const before = accounts.checking
        await Promise.resolve()
        accounts.checking = before - TRANSFER_AMOUNT
        accounts.savings += TRANSFER_AMOUNT
      }

      async function deposit() {
        await Promise.resolve()
        accounts.checking += DEPOSIT_AMOUNT
      }

      // Bug: transfer and deposit interleave across await
      await Promise.all([transfer(), deposit()])
      return accounts
    },
    (accounts) => {
      const total = accounts.checking + accounts.savings
      return total === EXPECTED_TOTAL
        ? null
        : `Lost deposit: total is ${total} (expected ${EXPECTED_TOTAL})`
    },
  )
}
