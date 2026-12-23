# V1 fixed-size HYPE perpetual orders

EavefiPerpV1 runs on HyperEVM testnet 998. A THEN can open a fixed-size HYPE long or short without reading the owner's spot balance. Each order uses one fresh, isolated, funded contract wallet. The existing EavefiCoreHedgeV1 engine still sizes short hedges from available spot HYPE. Sign each strategy for its own engine. The two signing formats cannot be mixed.

| Testnet deployment | Address |
| --- | --- |
| EavefiPerpV1 | `0xfaE109F33afec786Ed1b54C3dE8e6b8C48117Df6` |
| Factory for this engine | `0x78190cC73fb932a31f214377220817b0924dE1A1` |
| HyperEVMRead | `0x958013415f2f9b53a7794D1be25693978287d26e` |

The constructor verifies the existing immutable reader by address and code hash. The factory and engine pin each other. Use the factory above to discover these strategies. The web hedge builder continues to export percentage hedges. Use the contracts CLI for directional strategies.

## Prepare a strategy

Follow the [V1 wallet funding and registration guide](V1-HEDGE.md) with the perpetuals engine and its factory. Create a fresh wallet per THEN, budget the fee allowance, and check the actual isolated leverage on Core. The leverage field checks an existing setting. It does not change it.

Use the same input envelope, replacing the percentage THEN with an order like this one. The values illustrate the format only.

```json
{
  "kind": "then",
  "asset": "HYPE",
  "side": "long",
  "leverage": 10,
  "limits": {
    "size": "0.25",
    "limitPrice": "50",
    "maxUsd": "30",
    "slippage": "0.3",
    "budgetUsd": "3.02"
  }
}
```

- Set `side` to exactly `long` or `short`. Size is in HYPE in multiples of 0.01. The entire requested size must fit the margin, notional and budget checks. No automatic resizing occurs.
- Longs buy at the best ask plus permitted slippage, capped by the signed maximum price and rounded down to a valid tick. Shorts sell at the best bid minus permitted slippage, bounded by the signed minimum price and rounded up. Slippage is in percentage points from 0 to 1.
- The testnet admission range is $10 to $1,000. A budget includes the initial margin and the protocol and trigger fee allowance. Sell price improvement can increase actual notional. Partial or missing fills may leave the fee reservation and next stage pending.
- IF and AND still use one market snapshot. Consider a spread condition when the book is thin. This condition cannot ensure depth or a fill.
- The owner can close a long with `closeLong` and a minimum sell price, or a short with `closeShort` and a maximum buy price. Both use reduce-only IOC. Use `closeWithExit` with the current exit revision when a rule is active. For longs, take profit above entry and stop below entry, with a stop sell floor at or below the stop. Reverse these inequalities for shorts. An exit needs a call from an authorized address.
- Cancelling a strategy or letting it expire leaves open positions and wallet funds in place. Review remaining exposure and withdraw manually. V1's [30-day expiry and support policy](V1-HEDGE.md) also applies here.

```sh
npm run build
node scripts/v1-hedge.mjs --perp-probe
node scripts/v1-hedge.mjs --perp-plan input.json
node scripts/v1-hedge.mjs --perp-plan input.json SIGNATURE
node scripts/v1-hedge.mjs --perp-update PREVIOUS_ID replacement.json
node scripts/v1-hedge.mjs --perp-update PREVIOUS_ID replacement.json SIGNATURE
```

The CLI prepares typed data or unsigned transaction calldata. Review the chain, engine, wallet, fee budget and direction before signing. Use a fresh nonce when replacing an unexecuted strategy. Keep the owner, source and caller policy unchanged.

## Integration

The EIP-712 Action names the direction explicitly as `bool isBuy`, followed by `size`, `maxUsd` and `limitPrice`. See [perpTypes](../lib/policy.mjs). The deployed provider selectors keep the v3 tuple shape. `perpWire` maps those fields into the existing ABI slots for submission and `perpMessage` reverses the mapping for verification. In this engine only, the ABI ratio slot must be 0 for short or 1 for long. Sign the typed message, never the encoded ABI object. The original hedge engine rejects both values. Every strategy still binds the verifying contract, owner, trigger, nonce, expiry and actions.

## Verification on chain 998

Run `node tests/perp-testnet.mjs` after building to verify both public registrations, signing formats, cancellations and absence of submitted order receipts. Run `node tests/exit-testnet.mjs` for exit checks using synthetic positions on the testnet RPC.

| Step | Block | Transaction |
| --- | --- | --- |
| Deploy | 72688406 | `0x712874027fbf379acf497bbb63e6c9cf908b51d156b08364c93e6dc29960c8d6` |
| Register long | 72688440 | `0xd1956aada313eb9f21dc716e127c438985e2934976b80db65da6bb0cba3084c5` |
| Replace with short | 72688482 | `0x1821e812916837060b0bfde77299565128b5eb7d75ef22ae7d5f498e476dd706` |
| Cancel | 72688511 | `0xf23ec15c1b05014e9ebe0d7253ac3bc4d78b177ff6dcb6483cf6fd48dc62a631` |

Before cancellation, testnet eth_call simulated a 0.25 HYPE long at block 72688462 and a short at 72688485. Separate writer overrides compared the exact encoded IOC bytes, including side, size, limit, reduce-only flag and client ID. The bid was $44.475 and the ask was $97.509. No market order was broadcast. Exchange fills and live fill settlement remain unverified. The fee approval was revoked and the 4 test USDC left after activation were returned to the owner.
