# V1 HYPE/USDC spot on HyperEVM testnet

For a **buy followed by a take-profit sale using the same funds**, use the [paired spot guide](V1-SPOT-PAIR.md). The paired engine derives the bid threshold from the confirmed fill. It requires its own wallet and signature.

The original fixed-order engine below remains available. A THEN can buy a fixed quantity of HYPE with spot USDC or sell HYPE already in a contract wallet. Each action has its own wallet. A second action cannot automatically spend the first action’s proceeds. The web builder still creates short hedges. Use the contracts CLI for spot. Keep [perp](V1-PERPS.md), hedge and spot strategies separate.

| Chain 998 deployment | Address |
| --- | --- |
| EavefiSpotV1 | `0x1631CE5c38b81D5c465Fd66890B338d6487BAc73` |
| EavefiSpotFactoryV1 | `0xb486a4D0A9616A7E8F2fbf4E5917CDB59b545862` |
| EavefiSpotReadV1 | `0xDA8c32A3AC2f6Cc02F671f7fE13aa4Bb7cc0243d` |
| EVM test fee token, six decimals | `0x2B3370eE501B4a559b57D449569354196457D8Ab` |

## Before signing

1. Use an active HyperCore account. Call `createSpotWallet(maxFeeE6)` on the factory from the address that will own the strategy. Read `SpotWalletCreated` and verify `owner()` and `factory()` on the child. Only this owner can withdraw to their own HyperCore spot account.
2. Fund the **child’s HyperCore spot account** with USDC for a buy or HYPE for a sell. Use only these two tokens. Perp collateral, EVM transfers and unrelated tokens have no withdrawal path here. In this run the sender paid 1 extra spot USDC for each new account activated by a USDC transfer. Confirm the current fee in your wallet. Wait for `balances()` to show an active account and available inventory in E8.
3. Set one wallet per THEN in `hedges`, in order. Set `owner`, `engine`, `initialTrigger`, `at` (current Unix seconds) and `nonce` (unused decimal string). Omit `initialTrigger` for open competition or specify an authorized caller. Use `plan.version = 2`, `plan.network = "testnet"` and a future `plan.expiry` no more than 30 days away. The following `plan.blocks` illustrate the buy used in the live test. The permissive conditions were chosen to exercise execution.

```json
[
  {"kind":"if","asset":"HYPE","field":"mark","op":"ge","value":"1"},
  {"kind":"and","asset":"HYPE","field":"bid","op":"ge","value":"1"},
  {"kind":"then","asset":"HYPE","side":"buy","limits":{"size":"0.12","limitPrice":"135","maxUsd":"18","slippage":"0.3"}}
]
```

Use `"side":"sell"` with a minimum acceptable price for a sale. A buy limit is the maximum payable per HYPE. Size steps are 0.01 HYPE. Minimum order value is $10. Maximum admission cap is $1,000. Slippage is in percent, up to 1%. The engine rounds toward the protective side of the signed limit. No margin budget or leverage above 1 is allowed. A better sell price can exceed the admission cap and halt further stages.

## Registration and execution

Run `npm run build` to generate ABIs in `dist/contracts.json`. The CLI prepares data offline. Inspect addresses, amounts and calldata, simulate on chain 998 and sign with your wallet. Use `--spot-probe` for a live deployment estimate or `--spot-deploy TREASURY` to prepare another deployment.

```sh
npm run v1:hedge -- --spot-plan input.json
npm run v1:hedge -- --spot-plan input.json SIGNATURE
npm run v1:hedge -- --spot-update OLD_ID revised.json SIGNATURE
```

Sign the returned EIP-712 message with `buySpot`. Only the signed strategy uses this schema. For the v3 provider ABI, `spotWire` converts `buySpot/size/limitPrice` to `ratio/maxSize/floor`. Approve the engine for the displayed `totalFeeLimitE6` in the EVM fee token. The example needs 9,000 units or 0.009 test USDC. The fee reserve is separate from Core trading inventory.

Providers should use this engine and its reader for preflight. HYPE mark, bid and spread use testnet spot pair `@1035`, with [asset ID](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/asset-ids) 11035 for BBO and orders. Other assets retain V1 market reads. A perp quote can give a different trigger result. The contract checks the predicates again at `execute(wire, expectedIntent)`. Each wallet submits at most one [CoreWriter](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/hyperevm/interacting-with-hypercore) IOC. A successful EVM transaction alone cannot prove a fill.

## Settlement and withdrawal

Export the child’s HyperCore `userFills` array to `fills.json`. Check the market, side, quantity, price and client ID (low 128 bits of the intent). The owner must confirm the gross fill before withdrawing to settle fees and advance. The CLI uses the signed quantity, sums the matched trades, and rejects duplicate trade IDs.

```sh
npm run v1:hedge -- --spot-confirm FACTORY OWNER INTENT buy 0.12 fills.json
npm run v1:hedge -- --spot-withdraw WALLET OWNER HYPE 0.119916 1
npm run v1:hedge -- --spot-ack WALLET OWNER 1
```

The confirmation is an **owner attestation**. The contract checks a later Core block, the exact spent balance, the received balance within 10 basis points of gross, absence of holds and the signed limit. These checks cannot authenticate an individual exchange receipt or prove the exact sell fee. An unrelated deposit can invalidate the evidence. A missing, partial or unconfirmed fill can leave the strategy and fee reserve locked indefinitely. This version is experimental.

After the final fill, call `releaseClosed(id)` on a later block to release the strategy reservation. Use `claimRoyalty()` for the unused fee reserve or earned fees. The protocol and trigger shares are 0.035% and 0.015% of gross value, rounded down individually to six decimals.

Withdrawals are independent of settlement. Check `nextId()`, use your available amount, then verify the transfer in both accounts’ HyperCore ledgers before acknowledging that ID. Repeat for the other asset. A withdrawal permanently retires the wallet for trading and prevents any outstanding fill from being confirmed. Cancellation and expiry do not return funds. Withdraw before V1 support ends.

## Testnet verification

Run `node tests/spot-testnet.mjs` after building. It reads the deployment, registrations, signatures, submitted orders, live fills, royalty splits and returns without signing. See [testnet transaction evidence](V1-SPOT-RUN.md).
