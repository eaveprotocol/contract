# Conditional Core hedges

V1 support may end if managed signing replaces this flow. Cancellation and expiry do not automatically refund USDC. Withdraw from the original wallet before support ends. Partial fills and unfilled orders can leave reserves locked.

Check the engine, factory, fee recipient and order limits. Use a fresh nonce for amendments. Verify both ledgers before releasing withdrawal locks. The examples below cover separate operations. Review each independently.

```sh
npm ci --ignore-scripts
npm run test:v1-hedge
npm run --silent v1:hedge -- --probe
npm run --silent v1:hedge -- --artifacts > /tmp/eave-hedge-artifacts.json
npm run --silent v1:hedge -- --deploy "$TREASURY" > /tmp/eave-hedge-deploy.json
```

```sh
npm run --silent v1:hedge -- --treasury "$FACTORY"
npm run --silent v1:hedge -- --propose-treasury "$FACTORY" "$OWNER" "$NEXT"
npm run --silent v1:hedge -- --accept-treasury "$FACTORY" "$NEXT"
npm run --silent v1:hedge -- --treasury "$FACTORY"

npm run --silent v1:hedge -- --cancel-treasury "$FACTORY" "$OWNER"
```

```sh
node tests/vendor/eavefi-trigger.mjs --factory "$FACTORY" --caller "$CALLER" --from-block "$DEPLOY_BLOCK" --follow
```

```sh
npm run --silent v1:hedge -- --cancel "$ENGINE" "$OWNER" "$ID"

npm run --silent v1:hedge -- --update "$ID" next.json
npm run --silent v1:hedge -- --update "$ID" next.json "$SIGNATURE"
```

```sh
node scripts/v1-exit.mjs "$FACTORY" "$OWNER" "$INDEX" "$CALLER"
node tests/exit-testnet.mjs
```

## Sample testnet plan

Replace the example addresses, timestamps and nonce before use. The fee ceiling for this plan is 0.03 USDC.

```json
{
  "engine": "0x1111111111111111111111111111111111111111",
  "owner": "0x2222222222222222222222222222222222222222",
  "hedges": [
    "0x3333333333333333333333333333333333333333"
  ],
  "at": 1800000000,
  "nonce": "7",
  "plan": {
    "version": 2,
    "expiry": 1800003600,
    "network": "testnet",
    "blocks": [
      {
        "kind": "if",
        "asset": "HYPE",
        "field": "mark",
        "op": "ge",
        "value": "50"
      },
      {
        "kind": "and",
        "asset": "HYPE",
        "field": "spread",
        "op": "le",
        "value": "0.1"
      },
      {
        "kind": "then",
        "asset": "HYPE",
        "leverage": 10,
        "ratio": 25,
        "limits": {
          "maxSize": "1",
          "floor": "48",
          "maxUsd": "60",
          "slippage": "0.5",
          "budgetUsd": "7"
        }
      }
    ]
  }
}
```
