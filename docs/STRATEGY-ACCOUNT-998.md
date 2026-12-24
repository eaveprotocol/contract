# Strategy accounts on HyperEVM 998

This is a separate testnet candidate. Existing V1 factories and clones continue to use their original wallets. There is no upgrade, migration or automatic movement of balances.

## Account model

The factory creates one strategy clone and binds all actions in the same transaction. The clone is the HyperCore account and the caller of CoreWriter. Every `wallet(i)` equals the strategy address. Each strategy has its own inventory. The factory, Spot, Margin and Funds modules coordinate execution and do not receive the user's Core balances.

- The EIP-712 domain is `Eave Strategy Account`, version `1`. The factory requires atomic registration with `provisionAll = true`.
- The owner activates and funds one strategy address on HyperCore. Registration alone does not activate the Core account. Spot inventory and Perps margin remain separate. The owner can move native USDC between them.
- A single account nets each Perp market. A plan can use that market once. Opening requires a flat position and the signed margin mode and leverage to match the venue. Position exits use the owner-only reduce-only IOC path. Percentage hedges use the strategy's eligible free Spot inventory. The owner still provides the EVM USDC allowance for Perp royalties.
- A submitted order blocks transfers until reconciliation. A transfer in progress blocks new orders. Do not deposit during reconciliation. Spot reserves are summed across actions by account and token.
- Spot withdrawals send all available inventory to the registered owner's Spot account. Perp withdrawals specify a six-decimal amount and return to the owner's corresponding venue. Check the result on HyperCore before acknowledging. A CoreWriter submission receipt alone does not establish a fill or transfer.
- A fee requires a matching later debit. If unrelated activity prevents matching for 20 minutes, the owner can quarantine the fee and resume unrelated transfers. The owner and the original recipient must both call `resolveFee(key, token, part, id, paid)` with the same result. A paid decision releases the reserve. An unpaid decision allows a separate retry.

## Test and deploy

Run `npm run test:account` with the repository's Node version and installed dependencies. Tests use ephemeral Anvil accounts and local mock precompiles. They do not prove live HyperCore matching, funding or withdrawal behavior.

For a separate 998 deployment, run `npm run sign:account:998`. The browser signer is served on `http://127.0.0.1:18796/`. Verify the selected account, which becomes the administrator and initial fee recipient. The signer checks 998, deployment inputs and the six deployed runtimes. Factory and module deployment may require large blocks. The browser signs each transaction.

After the four deployments and module connection are confirmed, the signer writes `data/account-998.json`. Use this report with the landing account profile. Keep the matching `dist/account/pins.json` synchronized with `vendor/unified/account-998-pins.json` in landing. If the Solidity build changes, review the creation hashes in `scripts/account-testnet.mjs` before deploying.

Before promotion, verify an actual testnet deposit, transfers in both directions, mixed fills, fee settlement and withdrawal to the owner. The candidate factory rejects chain 999.
