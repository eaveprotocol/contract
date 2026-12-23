# V1 factory and Core wallet review

The internal review on 2026-12-18 covered wallet creation, ownership, L1Read balances, units, CoreWriter withdrawals, pending locks and unsigned requests. Local tests used mock ledgers and Solidity contracts. Public testnet checks simulated constructors only.

Conditional orders, external agents, provider rewards and Hyperliquid internals were outside scope. This review predates the current build.

```sh
npm run test:v1
npm run verify
npm audit --omit=dev
npm run --silent v1:wallet -- --probe --owner 0x2222222222222222222222222222222222222222
```
