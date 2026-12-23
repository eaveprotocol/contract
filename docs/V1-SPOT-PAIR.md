# V1 spot buy and take-profit sell

On HyperEVM testnet 998, use one contract wallet for a HYPE/USDC buy followed by a sale of the HYPE credited by that buy. The owner signs the percentage in advance. After a qualifying full buy, anyone can relay the Core balance changes to arm the target. This requires a second transaction but no new owner signature. A trigger provider can then submit the sale at or above the target.

| Deployment | Address |
| --- | --- |
| EavefiSpotPairV1 | `0xea7Ea7f8363A8Dad0A5f7cfD0cc635e442397C77` |
| EavefiSpotPairFactoryV1 | `0x095B542EcfE4aE55616FA37777378Bb143590f73` |
| EavefiSpotReadV1 | `0xDA8c32A3AC2f6Cc02F671f7fE13aa4Bb7cc0243d` |
| EVM test fee token | `0x2B3370eE501B4a559b57D449569354196457D8Ab` |

Deployment transaction `0xe5c03db844ba68894096725cb2e0915a482864cced63a38423e44ebd5621c047` was included in block 72694933. The [original spot engine](V1-SPOT.md) keeps its separate-wallet behavior. Existing strategies, signatures and balances stay where they are. The previous pair engine `0x55D4AFfE6906C481eF2b6FA42CaCefE1dbEd7C9D` and factory `0x6371d718c50BE82ac5405238dbB7245b3E391811` still require manual confirmation. Use a fresh child on the new factory.

## Web flow

Open `/v1/spot.html` in the V1 web build on chain 998. Connect the owner wallet, create a strategy wallet and copy its address. Transfer spot USDC from HyperCore and refresh to check the balance. Set the buy condition, limits, gain, expiry and optional order trigger. Review the fee allowance, typed strategy and registration separately. A provider must monitor and submit each eligible order. The page can retry settlement and allows the owner to review fills, cancel and withdraw. Closing the browser does not start a provider.

## CLI flow

### Set up one wallet

1. Run `npm ci --ignore-scripts` and `npm run build`. Use the ABIs in `dist/contracts.json`. Call `createSpotWallet(9000)` on the pair factory from your active HyperCore account. The argument is the maximum fee reserve **per order** in six-decimal test USDC units for the example below.
2. Verify the `SpotWalletCreated` event, child `owner()` and `factory()`. Fund only that child's **HyperCore spot account**. The second reservation key is an identifier. Never send assets to it. Only HYPE and USDC spot withdrawals are supported.
3. For the example, fund the child with 18 spot USDC and allow extra for account activation. The prior testnet run charged the sender 1 extra USDC to activate a new account. Check `balances()` for activation and available funds. No separate sell inventory is required.
4. Set the EVM fee token allowance for the pair **engine** to the returned `totalFeeLimitE6`. With two $18 caps the allowance is 18,000 units (0.018 test USDC). The fees are reserved separately on submission and settled on confirmation. The protocol share is 0.035% and the trigger share is 0.015% of gross value, rounded down per share.

### Prepare and sign

Write the following template to `input.json`. Replace the owner and wallet addresses, set `at` to the current Unix time in seconds, set a future expiry within 30 days and use a fresh nonce. The entry condition is illustrative. Set `initialTrigger` to an authorized address to restrict calls, or omit it for open competition.

```json
{
  "engine": "0xea7Ea7f8363A8Dad0A5f7cfD0cc635e442397C77",
  "owner": "OWNER_ADDRESS",
  "wallet": "CHILD_WALLET_ADDRESS",
  "nonce": "1",
  "at": 0,
  "plan": {
    "network": "testnet",
    "version": 2,
    "expiry": 0,
    "blocks": [
      {"kind":"if","asset":"HYPE","field":"mark","op":"le","value":"134"},
      {"kind":"then","asset":"HYPE","side":"buy","limits":{"size":"0.12","limitPrice":"135","maxUsd":"18","slippage":"0.3"}},
      {"kind":"if","asset":"HYPE","field":"gainPct","op":"ge","value":"1"},
      {"kind":"then","asset":"HYPE","side":"sell","limits":{"maxUsd":"18"}}
    ]
  }
}
```

```sh
npm run v1:hedge -- --pair-plan input.json
npm run v1:hedge -- --pair-plan input.json SIGNATURE
npm run v1:hedge -- --pair-update OLD_ID revised.json SIGNATURE
```

The CLI prepares unsigned transactions. Inspect and simulate each transaction before signing. Sign the EIP-712 message for the pair engine. The buy action signs its maximum price in E8. The sell action signs the relative target in basis points in `buyLimitE8OrGainBps`. A `gainPct` of `"1"` gives 100 bps. The accepted range is 0.01% to 100% in steps of 0.01%. The signed size on the sell is an upper bound equal to the gross buy size.

Each pair has exactly two actions. The entry can include AND conditions. The sell has zero negative slippage and uses the best bid as its IOC limit. Each order must meet the $10 minimum and its signed admission cap of at most $1,000. Leave room in the sell cap for price appreciation. A price above the cap can prevent submission even after the target is reached.

## Confirm fills and recover funds

Wait for a later Core block after each submission. A provider or the owner can prepare this transaction, simulate it against the current factory and send it with their own gas.

```sh
npm run v1:hedge -- --pair-settle FACTORY CALLER INTENT
```

The factory checks both asset deltas and the tested 7 bp taker fee. On buys the increase in `entryNtl` must equal the USDC spent. On sells the HYPE debit and net proceeds must match the full order at its submitted bid. These are ledger checks, not an order-level proof. Avoid other transfers while a fill is pending. The relayer cannot choose the price, quantity, recipient or royalty beneficiary.

**Owner fallback.** A different fee or a better sell price may require `confirmFill` if all full-fill checks still pass. Export the child’s HyperCore `userFills` as JSON. Verify the client ID, side, quantity, price, venue and fees for each fill. On the factory, confirm the full buy first, then the full sell after it actually fills. The example quantities below come from the test case. Use the actual sizes from the buy receipt and `ExitArmed` event.

```sh
npm run v1:hedge -- --pair-confirm FACTORY OWNER BUY_INTENT buy 0.12 fills.json
npm run v1:hedge -- --pair-confirm FACTORY OWNER SELL_INTENT sell 0.11 fills.json
npm run v1:hedge -- --pair-withdraw WALLET OWNER USDC AMOUNT NEXT_ID
npm run v1:hedge -- --pair-ack WALLET OWNER ID
```

Both paths require a later Core block and matching spent and received balances. A full buy of 0.12 HYPE at 133.99 USDC with a 0.000084 HYPE exchange fee credits 0.119916 HYPE. A 1% rise gives 135.3299, rounded up to 135.33. Only 0.11 HYPE fits the 0.01 lot size, leaving 0.009916 HYPE. Existing inventory is excluded. A gross price rise does not guarantee the same net return.

An EVM receipt only confirms submission. Partial, unfilled or unconfirmed orders and unrelated transfers can leave the strategy and fee reserve locked. Use `cancelRemaining` while a buy is pending to stop its exit. Use `cancel` while active and `releaseClosed` on a later block after a completed or terminated strategy with confirmed fills. Claim unused fees via `claimRoyalty()`.

Only the owner can withdraw, always to their own HyperCore spot account. Any withdrawal permanently disables further orders and unconfirmed settlement for this child. Check the ledger before acknowledging each withdrawal ID. Repeat for remaining HYPE. Nothing is returned automatically on cancellation, expiry or V1 retirement.

## Trigger providers and verification

Run the updated provider kit from block 72694933 or the registration block. Pass the complete simulated candidate to `dispatch(result, submit)`, including `operation: "settle"` for submitted orders. Supply your own signer callback. The CLI does not broadcast. Settlement is open even for restricted order triggers.

Track `StrategyRegistered` and lifecycle changes on the pair engine. Convert the signed policy with `pairWire` for v3 calldata. The first reservation key is the wallet. The second comes from `factory.exitKey(wallet)`. Both resolve to the child through `walletFor`. The wire-level second IF checks for a positive bid. Its signed action carries the gain. Wait for `ExitArmed(id,wallet,targetPrice,size)` from the bound factory and filter on the actual HYPE spot bid from the reader. Skip zero sizes, withdrawn wallets and inactive strategies. Simulate `execute(wire, orderIntent(id,1,0))` before sending. The child rejects bids below its stored target even if a caller skips the filter.

Run `node tests/spot-roundtrip-testnet.mjs` after building. It checks the live deployment, earlier [buy receipt](V1-SPOT-RUN.md), signed digest and target math. The two-stage replay uses testnet `eth_call` overrides for the book, balances, activation, fee token and elapsed time. It checks lower, equal and higher bids, a different entry price under the same signature, prior holdings, withdrawal, premature execution, replay and both settlements. The replay never submits a real order.

### Live test on chain 998

Wallet `0x8dEe0A7eE79De911f01e55382dA6C693aA796096` received [a full buy](https://app.hyperliquid-testnet.xyz/explorer/tx/0x2c7d4af90bc296692df70430e2e1640000b862dea6c5b53bd045f64bcac67053) of 0.12 HYPE at 133.99. The EVM submission was `0x82c5e480bd291d982b9089fed1ef4537813eaa0e0d59195cf40ffd42f95cb9e5`. A different account relayed `0x305ea1f09381e5aa0cd42ba952f095c267c0ed27fb4957150cb1ef1b335bde74` in block 72695072, consuming 262,358 gas. The test checks this receipt, caller, exit event and settled value. The observed bid was below 135.33. No live sell was submitted. After cancellation the owner recovered 0.119916 HYPE and 1.9212 USDC from the child.

### Replay at block 72695506

| Entry price | Best bid | Calculated target | Simulated result |
| ---: | ---: | ---: | --- |
| 133.99 | 90.003 (observed) | 135.33 | No sell |
| 133.99 | 135.32 | 135.33 | No sell |
| 133.99 | 135.33 | 135.33 | 0.11 HYPE sold |
| 133.99 | 135.34 | 135.33 | 0.11 HYPE sold, 10 existing HYPE excluded |
| 133.99 | 135.33 | 135.33 | No sell after withdrawal |
| 130.00 | 131.29 | 131.30 | No sell |
| 130.00 | 131.30 | 131.30 | 0.11 HYPE sold |

The same signed policy was used throughout. The replay simulates both fills and uses the earlier live buy for comparison. It broadcasts no transactions.
