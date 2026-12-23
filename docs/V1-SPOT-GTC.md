# Conditional cancellation of a HYPE spot order

Use `/v1/gtc.html` on the chain 998 web build. This is a separate strategy from the [IOC buy and take-profit pair](V1-SPOT-PAIR.md). Follow the link in the V1 builder or spot page. It opens a fresh GTC form. The hedge draft and any existing orders stay unchanged.

1. Set an entry condition on the HYPE/USDC best bid, a limit price and size. For example, when the bid reaches 100 USDC, place a GTC limit buy for 0.12 HYPE at 95 USDC.
2. Set the cancellation condition, for example a bid of 90 USDC or less. The condition cancels only the remaining size. It does not sell previously filled HYPE. If both conditions hold before submission, placement is blocked.
3. Set an expiry of up to 30 days and optionally restrict both calls to a provider address. Review and register the policy from the active owner account. The registration transaction binds the conditions, order parameters, expiry, provider and owner to a single-use wallet.
4. Fund its HyperCore spot account with USDC for a buy or HYPE for a sell. Allow for new-account activation. Approve the EVM test fee token limit only after reviewing all strategies on the factory. They share one allowance. Revoke any unused allowance after stopping a strategy.
5. Run a provider. It can call `place(id)` once. Watch the submitted order even if it is only partially filled. On a later Core block, once the relevant asset is held, the second IF or expiry enables `cancelOrder(id)`. The owner can use `cancelNow(id)` without waiting for the bid. Before placement, `stop(id)` terminates the strategy without sending a Core action.
6. Check the final Core order and trades, then use the owner confirmation flow. Claim fees or refunds and withdraw the available balances. Reconcile both ledgers before acknowledging a withdrawal.

## Execution and settlement boundaries

- [HyperCore actions](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/hyperevm/interacting-with-hypercore) use asset 11035, action 1 with TIF 2 and action 11 with the same 128-bit client order ID. The caller never supplies a cancellation target. A new wallet cannot cancel a different wallet’s order.
- No timer submits transactions. Expiry permits a cancellation request. A provider or owner must send it. A fill can race the request. A retry requires the hold to persist, a later Core block and a 30-second cooldown. No new price match is needed after the first accepted request.
- The web client checks `orderStatus` and `userFills` by client order ID. The contract checks the owner, inventory changes, absence of holds, price limit and net proceeds. It cannot prove a Core order status from L1Read. Confirmation remains an owner attestation. A zero or partial fill requires a recorded cancellation request. Full fills can settle directly.
- The original placement trigger earns 0.015% and the protocol earns 0.035% of filled notional up to the reserved order cap. Unused fees become claimable. A separate cancel earns no extra fee. A price improvement above the approved cap can leave a recorded fee shortfall.
- A rejected placement without an observable hold, an externally terminated partial order with no recorded cancel request, unexpected transfers or a net credit outside 99.9–100% of gross may leave fees unresolved. Only the owner can withdraw available assets to their own Core account. Withdrawal before confirmation permanently disables settlement. A new strategy uses a new wallet.
- Testnet only. No arbitrary external order cancellation, perpetual orders or automatic replacement orders.

## Verification

Run `npm run build` and `node tests/gtc-testnet.mjs`. The script checks deployed bytecode, CoreWriter payloads, order status and the released reserve using public reads. It also uses non-persistent chain 998 `eth_call` overrides for an exact bid threshold, caller restrictions, duplicate cancellation, outstanding holds and partial settlement.

| Chain 998 evidence | Value |
| --- | --- |
| Factory | `0x6381B4Ce775601D69D2E00Ea4913C34540f16317` (block 72729947) |
| Wallet | `0x6449b501134319A2AFBdF1e51268Aee5881849d3` |
| Core order | `67482654782`, client ID `0xe21125d7ae4dfe0479f305ef60f20f5e` |
| Place | `0x040efb8de73376a0e3a4dd910d16dc2653db4c03bbcfeb823436ee80bdcf0cda` |
| Cancel at expiry | `0xe64bfee47378270737913d15b69de477aac6eaea33f5850b21950ea214d2e065` |
| Confirm zero fills | `0x57cbb3fc59791da09e659f363ac62ceb86806846dd111c009ac8ba8f00d069d9` |
| Claim 0.0064 test USDC | `0x8c418da5d7cf5711a8228cc15a329fc9d4b2c5c1e317ce8ee479856bfd908fbb` |
| Return 0.08 HYPE | `0xfd4c3e3648080cc7071dbc343aede0388bd8e2e0dadba2a12251c7eb1286fc0f` |

The live test used the provider kit with the owner as the designated caller. A 0.08 HYPE limit sell at 160 USDC rested on the book. The conditional call was blocked before expiry. The provider submitted cancellation after expiry and Core reported `canceled` with no fills. The price-triggered cancellation and partial fill were simulated separately.
