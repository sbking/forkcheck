import type { CheckAPI } from "forkcheck"

export default function bankTransfer(check: CheckAPI) {
  const INITIAL_CHECKING = 100
  const INITIAL_SAVINGS = 0
  const TRANSFER_AMOUNT = 30
  const DEPOSIT_AMOUNT = 20
  const EXPECTED_TOTAL =
    INITIAL_CHECKING + INITIAL_SAVINGS + DEPOSIT_AMOUNT

  const first = check.choose("I/O completes first", ["transfer", "deposit"])
  check.exploreAsync(
    async () => {
      const accounts = {
        checking: INITIAL_CHECKING,
        savings: INITIAL_SAVINGS,
      }

      let releaseTransfer!: () => void
      let releaseDeposit!: () => void
      const transferReady = new Promise<void>(resolve => { releaseTransfer = resolve })
      const depositReady = new Promise<void>(resolve => { releaseDeposit = resolve })

      async function transfer() {
        const before = accounts.checking
        await transferReady
        accounts.checking = before - TRANSFER_AMOUNT
        accounts.savings += TRANSFER_AMOUNT
      }

      async function deposit() {
        await depositReady
        accounts.checking += DEPOSIT_AMOUNT
      }

      // Bug: transfer and deposit interleave across await
      const pending = Promise.all([transfer(), deposit()])
      if (first === "deposit") {
        releaseDeposit()
        releaseTransfer()
      } else {
        releaseTransfer()
        releaseDeposit()
      }
      await pending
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
