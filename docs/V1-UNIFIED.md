# Unified V1

## Current HyperEVM testnet deployment

The V1 builder and trigger kit on the `testnet` branch use [the verified 998 deployment](../releases/unified-v1-998.json) at `0xf1Ad47Cf299bdC29018281392C4d8eed85F19eeB` from block `73084825`. Run `npm run verify:unified:998` to recheck the deployment. The live trading records below refer to earlier test contracts.

## Market support in the current source

The existing `EavefiStrategyFactory` creates one strategy for a mix of spot, native perpetual and HIP-3 orders. The [HyperEVM mainnet deployment](UNIFIED-999.md) uses factory `0x6CBEe73446Ad1B047dFABBF653c7C1b7764E57C6` on chain 999 from block `54587082`. Existing clones and their signed plans retain the ABI and the code at their original addresses. The renamed fixtures under `tests/published-unified` differ from the historical 998 build.

The builder uses `eavefi-unified-markets-v1` and signs each predicate and action with its exchange asset ID. Spot IDs use the pair index plus 10,000. Native perps use their unfiltered universe index. HIP-3 uses 100,000 plus 10,000 times the venue index plus the local index. For HIP-3, perp metadata, mark and position2 reads use the venue and local index without the 100,000 offset. BBO, order and cancel use the exchange ID. See the [asset ID specification](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/asset-ids).

The account for each THEN is bound to its instrument when provisioned. Amendments cannot redirect a funded account. The market reader validates token indices and precision, the strategy checks all conditions at one Core height, and the executors reconcile fills before advancing. Prices and quantities use E8. Spot budgets use the asset spent. The current quote-token interface requires eight wei decimals. Base balances and fees convert to the token's transfer precision.

The updated source retains the minimum spot notional of 10 quote units and the minimum perpetual order value of 10 USD. Spot size follows the signed budget, fees and lot size. Perpetuals use the signed `maxUsd`, available margin and any additional budget. The executor reserves royalties on the effective cap and credits the owner for any unused amount after settlement. Amounts must fit the contract's numeric types.

The published 999 contracts still enforce the earlier 1,000 per-order limits. These source changes require a new deployment and verified runtime fingerprints. Existing strategies retain their original contracts.

Fixed-size long and short orders require a wallet with the signed leverage and margin mode. Ratio orders additionally require a verified spot mapping for HYPE, ETH or SOL, or BTC on 999. A single ratio strategy can use one underlying and at most 100% in total. A listing alone does not establish liquidity, margin eligibility, or the ability to fill. Check order limits and the collateral of the selected venue before funding a wallet.

Run `node scripts/unified-build.mjs` and `node --test tests/unified-markets.mjs tests/unified-package.mjs` for the current build. The local test uses mock Core precompiles and an ephemeral Anvil node. The [mainnet record](../releases/unified-999.json) and [runtime pins](../releases/unified-999-pins.json) describe the verified deployment. Live order execution was not tested on mainnet.

## Published HyperEVM 998 preview

This is a separate testnet preview. Existing orders, wallet addresses, allowances, signatures and event histories stay with their original deployments. Provider Kit 0.12.1 selects the test deployment below with `--candidate unified`. Use `--mainnet --candidate unified` for [chain 999](UNIFIED-999.md). No new agent or server is required.

## Spot cancellations and perpetual exits · 2026-12-20 UTC

Run `npm run test:unified:trades` after installing dependencies to recheck the [public order IDs and transaction hashes](../releases/unified-trades-998.json). The verifier reads testnet 998 receipts, Core order status, fills and account state. It requires no key and submits no transactions. Missing historical records, new deposits or changed orders may cause a later check to fail.

- **HYPE spot** used the unified factory below. Ten strategies produced ten filled orders and two unfilled GTC cancellations. The owner canceled the resting bid. A provider canceled the 0.08 HYPE ask at 150 USDC after expiry. Neither canceled order earned royalties.
- **ZRO perpetuals** used a separate test-only factory at `0x66d5cd2e39D8fd3A4CC7E6fcfe9462e65128189e`. The test build used market 32, a ZRO reader, 0.1 lots, five price decimals and a separate signing domain. Spot and ratio hedges were disabled. The standard V1 perpetual market remains HYPE. Keep the ZRO address out of release and provider configuration.
- Four ZRO strategies opened three longs and three shorts at 10× isolated leverage. Eight reduce-only orders closed all six positions. Two positions closed in two separate orders each. One short exited through a provider-triggered stop. The final long exited manually with protection armed. A script called the contracts from the provider wallet. These runs did not exercise unattended discovery, an exchange partial fill or a successful 1% take-profit exit.
- Of 36 test USDC deposited, six new accounts used 6 USDC for activation. Realized PnL was −0.0928 USDC and exchange fees were 0.081744 USDC. The owner received 29.825456 USDC back on Core. Separate EVM royalty claims paid 0.031792 USDC to the treasury and 0.013623 USDC to the provider.

### Who can cancel a resting spot order?

Only the owner can cancel the strategy or request manual cancellation. For the first provider cancellation request, the signed bid condition must hold or the strategy must have expired. A zero trigger allows any caller. A restricted trigger permits only the configured address on this path. Once cancellation is pending, the authorized caller may retry after 30 seconds if a later Core block still shows held funds. Expiry alone sends no transaction. Check Core order status after submission. A perpetual stop submits a reduce-only order against an existing position.

## Historical 998 run · 2026-12-20 UTC

[Public deployment and 29 transaction hashes](../releases/unified-998.json) · Factory `0xA6F8af09F5b2eCa7443f072a0B7A6C4DD5BF76e3` at block 72748125.

Run `npm run build:unified` followed by `npm run test:unified:live` to verify on-chain receipts, the registered strategy, Core fills and final state without a signing key. Run `npm run test:unified:998` separately for simulations. Later deposits, another approval or unavailable historical data can invalidate the current-state checks.

The owner created one clone with deferred provisioning, created the two Core wallets separately and replaced the signed plan before entry. Large blocks were enabled for the deployments and the perpetual wallet creation, then disabled. A separate funded provider address executed both orders.

- IF BTC mark ≥ 20,000 USDC AND HYPE spot spread ≤ 50%. These thresholds deliberately accommodated a wide testnet book.
- THEN buy 0.08 HYPE spot at a limit of 135 USDC. The order filled at 133.99. The provider kit discovered and relayed the spot entry and settlement through a test harness. The owner received 0.079944 HYPE after exchange fees and 0.08084040 USDC in change. Protocol and provider received 0.00375172 and 0.00160788 USDC respectively.
- THEN short 0.12 HYPE at a floor of 88 USDC. While the bid was below the floor the order could not proceed. The same provider used the strategy directly when the quote recovered. The short filled at 89.339 with 10× isolated leverage. The owner closed it with a reduce-only IOC at 97.509. The price loss was 0.9804 test USDC, plus 0.010089 in exchange fees.
- The provider lacked the estimated gas headroom for the final reconciliation. The owner relayed it and the original provider retained the reward. The EVM USDC reserve of 0.007500 split into 0.003752 for the protocol, 0.001608 for the provider and 0.002140 back to the owner.
- Both wallets incurred 1 test USDC each for activation. The perpetual wallet returned 4.009511 test USDC. Both wallets ended with no outstanding orders or positions and zero spendable inventory. Remaining approval and unclaimed royalties were zero. The provider returned unused test gas. EVM gas across the 29 transactions totaled 0.00265660989 test HYPE.

## One factory and one strategy

A user signs and deploys one EavefiStrategy through EavefiStrategyFactory. The factory indexes the owner and publishes StrategyChanged for discovery. Each clone stores its complete signed plan. A provider reads plan() and the latest trigger() and can only request the next intent.

```mermaid
flowchart TD
  User -->|create| EavefiStrategyFactory
  EavefiStrategyFactory -->|clone| EavefiStrategy
  EavefiStrategyFactory -. StrategyChanged .-> Provider
  Provider -->|execute or reconcile| EavefiStrategy
  EavefiStrategy -->|IF and all ANDs| Conditions
  Conditions -->|same Core height| L1Read
  EavefiStrategy -->|spot THEN| UnifiedSpot
  EavefiStrategy -->|perpetual THEN| UnifiedMargin
  UnifiedSpot --> EavefiSpotAccount
  UnifiedMargin --> EavefiHedgeWalletV1
  EavefiSpotAccount --> CoreWriter
  EavefiHedgeWalletV1 --> CoreWriter
  CoreWriter --> HyperCore
```

The two executors have separate accounting and enforce different order constraints. Each THEN gets its own Core wallet to isolate balances, holds, fees and evidence of fills. A spot buy followed by a short requires two separately funded wallets. Buying HYPE does not fund the short or add to the personal spot balance used by percentage hedges. Use a fixed short when the intended quantity is independent of the owner's holdings.

## Build and verify

Use Node 24 and the locked dependencies. Run `npm run test:unified:998` from this repository. The build uses solc via IR, Cancun and one optimizer run. It emits `dist/unified/contracts.json` and `dist/unified/pins.json`. The production build enforces the runtime and creation limits. UnifiedSpot is close to the runtime limit.

The first test checks live reader bytecode, production constructor simulations, real BTC mark and HYPE books, ABI consistency and client bindings. Provider lifecycle events in this test are fixtures. The second build rewrites read precompile addresses for the replay only. The replay uses a temporary signer, simulated ledger, USDC and writer inside testnet eth_call state overrides. No transaction is broadcast. Never deploy replay.json or the probe. Passing these tests does not establish actual trade execution, gas costs, activation, withdrawals or payout delivery.

1. On 998 use the pinned HyperEVMRead at `0x958013415f2f9b53a7794D1be25693978287d26e`. Its deployed code hash is checked by the constructor. A rebuild with different optimizer settings is not interchangeable.
2. Deploy `EavefiStrategyFactory(998, reader, admin, treasury)` with a Core-active treasury. Record the deployment block. Deploy `UnifiedSpot(factory)` and `UnifiedMargin(factory)`. Only the admin can call `connect(spot, margin)` once. Verify the binaries and bindings before accepting the deployment. The admin cannot change either executor after connection.
3. Use `inspectDeployment(provider, factory, pins)` from `scripts/unified-client.mjs` with an EIP-1193 provider. Independently verify the factory address, admin and treasury. Set `EAVE_UNIFIED_FACTORY` only on the separate web testnet build. The kit takes `--candidate unified --factory ADDRESS --caller ADDRESS --from-block BLOCK --follow`.
4. For a new build, sync the generated pin file to the kit's `unified-pins.json` and the web's `vendor/unified/pins.json`. Copy the client to `vendor/unified/unified-client.mjs`. Rebuild the kit, refresh the bundled CLI in both consumers and refresh the web ZIP. Run the release comparison in the web repository. Keep the original candidate pins unchanged.

## Plan and execution

Use integer E8 for quantities, dollar values and percentage points. A spread cap of 0.1% is 10000000. Spreads compare against the midpoint without rounding. Expiry uses Unix seconds and must be in the next 30 days. A plan supports up to eight THENs and twelve conditions in total. Each group starts with IF and continues with zero or more ANDs. Assets 0 through 3 are BTC, ETH, HYPE and SOL. Fields 0 and 1 read the perpetual mark and bid, 3 reads its spread, 4 and 5 read the HYPE spot bid and spread. Spread is AND-only with an inclusive upper bound. Funding and OR are rejected.

```js
import {ZeroAddress} from 'ethers';
import {action,approval,strategyAddress} from './scripts/unified-client.mjs';

const plan = {
  expiry: Math.floor(Date.now()/1000)+86400,
  trigger: ZeroAddress,
  stages: [{
    conditions: [
      {join:0,asset:0,field:0,above:true,value:100000e8},
      {join:1,asset:2,field:3,above:false,value:10000000}
    ],
    actions: [
      action('spotBuy',{limit:100e8,budget:1200600000}),
      action('short',{size:12000000,maxUsd:20e8,limit:99e8,leverage:3,slippageBps:50})
    ]
  }]
};
```

The example uses illustrative prices. Read factory.count(owner) as the next index and verify factory.predict(owner,index) against strategyAddress. Sign the EIP-712 domain, types and message from approval(998,factory,owner,predicted,1,plan). The same EOA submits create(index,plan,signature,provisionAll). Choose false for staged provisioning, then call provision(i) for each wallet. Every wallet must exist before execution. Read wallet(i) from the clone before sending any funds. Never fund the registry, strategy clone or executor.

Spot buys spend USDC and sells spend HYPE, including royalties in the spend asset. The spot executor supports IOC, GTC with a cancel bid, and a paired IOC buy with gainBps. A paired sell uses the original spot wallet and its own target after a verified full buy. Perpetual entries support fixed long, fixed short and 25%, 50% or 100% short hedges. Match the actual isolated leverage on Core. Approval of EVM USDC to UnifiedMargin is separate from margin. Limit allowances to required royalties. The web preview builds IOC entries. Advanced spot options, Core funding and token approval are separate operations.

Call execute(nextIntent()) on the clone. The contract checks the caller, expiry, expected intent, IF, all ANDs and executor constraints. Wait for a newer Core block, then call reconcile(pending()). A verified full fill allows the next action at a later height. Conditions can change between calls. A new group checks its own IF. A settled partial fill or an over-cap perpetual result halts the strategy. Inconclusive fills remain pending. A flat position alone cannot prove zero execution. Incomplete perpetual settlement requires matching owner, provider and treasury attestations after the delay followed by reconciliation.

## Owner controls

- Before submission, update the plan using the current ID and a fresh signature at revision + 1. Preserve action count, provisioned wallet types and current caller restriction. setTrigger(id,address) separately changes the live permission. The signed plan retains the original trigger until the next signed edit.
- cancel(id) prevents further entries. A pending order still needs settlement. For resting spot orders use UnifiedSpot.cancelOrder(key(i),true) and verify the hold has cleared. Expiry never closes positions. Call expire() for an expired active strategy.
- For an unused spot wallet after termination call UnifiedSpot.stop(key(i)). Use available, withdrawalId, withdraw and acknowledge on UnifiedSpot. The spot withdrawal returns the available amount at execution. A protected fee reserve is unavailable for withdrawal.
- For perpetuals use the individual wallet's reduce-only close, balances, withdrawUSDC and acknowledgeWithdrawal. Verify the Core transfer outcome before acknowledging. The destination is always the owner. A completed percentage hedge can release its reservation via releaseHedge() once its wallets are flat.
- Public triggers may never call. Monitor each wallet and run a provider if execution is important. No funds are automatically forwarded to a future version.

## Monitoring one registry with Provider Kit 0.12.1

```sh
node eavefi-trigger.mjs --candidate unified --factory 0xf1Ad47Cf299bdC29018281392C4d8eed85F19eeB --from-block 73084825 --caller "$CALLER" --max-gas 800000 --follow
```

Set CALLER to the direct provider address. The CLI only simulates. The kit replays StrategyChanged and spot reservation events from block 73084825. It refreshes plans after changes and replays on reorg. All eligible current groups share one market read per pass. `contracts/tools/UnifiedQuote.sol` runs only as constructor bytecode inside eth_call. Separate calls with the same EVM block tag can observe different Core heights. A missing, stale or inconsistent quote blocks entries. No deployment is needed.

The monitor rotates through up to four matched strategies and four independent maintenance items per pass. Queued matches must pass again on a fresh quote. It simulates the exact call as the provider, checks the optional gas estimate ceiling in gas units and repeats those checks before dispatch. Each order still requires its own transaction and contract checks. Competing submissions can still revert. Monitor pending settlement separately, including after expiry.
