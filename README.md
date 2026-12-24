![Eave V1 contracts](docs/assets/header.svg)

# Eave V1 contracts

## Registered V1 factory on HyperEVM testnet 998

Use [the verified deployment](releases/unified-v1-998.json) at `0xf1Ad47Cf299bdC29018281392C4d8eed85F19eeB` from block `73084825`. It uses the published V1 creation code with testnet constructor arguments. The landing repository's `testnet` branch includes the same report for the builder and trigger kit.

With Node 24 and dependencies installed, run `npm run verify:unified:998` to check all five transactions, six deployed contracts and their connections against the public networks. This command only reads chain data. The earlier `releases/unified-998.json` remains available for historical replay.

## Rehearse or deploy a separate V1 instance

Use Node 24 and `npm ci --ignore-scripts`. Run `npm run test:unified:sign:998` to rehearse on local Anvil. It reads the four original creation transactions from HyperEVM 999 and verifies the pinned creation code. The 998 deployment uses that same code with testnet constructor arguments.

Run `npm run sign:unified:998` or open `testnet.cmd` on Windows. Open [the local signer](http://127.0.0.1:18798/) in your wallet browser. Check the 998 label. The connected account becomes the administrator and initial fee recipient. It needs an active testnet Core account and testnet HYPE for gas.

1. Choose **Connect and deploy**. Enable large blocks if prompted. This setting has a separate signature.
2. Review the address and gas before each of the four deployments and the final module connection. Use **Check deployment** after each confirmation. Avoid unrelated transactions from that account until all five steps finish.
3. After the last check, save the deployment record and restore the previous block setting. The server writes the public report to `data/unified-998.json` once the six contracts and their connections have been verified.

Reconnect with the same account and browser to resume. If a submission is uncertain, check wallet history and restore the existing transaction hashes before continuing. The signer never needs a private key or a seed phrase.

## Contract source

> **Compatibility** This source revision changes EIP-712 domains, factory identity and reader bytecode. The addresses and release fingerprints below describe earlier deployments. Use matching clients for those deployments. Verify and review new builds independently before signing or deploying.

Create conditional strategies that combine spot, native perpetual and HIP-3 orders in one signed plan. The factory creates a strategy for each plan. Trigger providers monitor its conditions and simulate the next action.

**HyperEVM mainnet** · **Chain 999** · [Deployment record](releases/unified-999.json) · [Runtime fingerprints](releases/unified-999-pins.json) · [Trigger provider kit](https://github.com/eaveprotocol/trigger)

## Mainnet deployment

Start indexing at block **54587082**, including the block itself. Use the factory as the registry for strategy discovery.

| Contract | Address on HyperEVM |
| --- | --- |
| Strategy factory | [`0x6CBEe73446Ad1B047dFABBF653c7C1b7764E57C6`](https://hyperevmscan.io/address/0x6CBEe73446Ad1B047dFABBF653c7C1b7764E57C6) |
| Strategy implementation | [`0x660038Ce4976f477382D29200f26CB5A871EFfDE`](https://hyperevmscan.io/address/0x660038Ce4976f477382D29200f26CB5A871EFfDE) |
| Market reader | [`0x5C0f4177d73f1A3a861e51bfB62AbC45f59EB619`](https://hyperevmscan.io/address/0x5C0f4177d73f1A3a861e51bfB62AbC45f59EB619) |
| Spot executor | [`0x9A1c3feD036b67ce15231645A7e78176582F731c`](https://hyperevmscan.io/address/0x9A1c3feD036b67ce15231645A7e78176582F731c) |
| Margin executor | [`0x46801BCF811E606A385F69affC91Aecbc6DF6b9e`](https://hyperevmscan.io/address/0x46801BCF811E606A385F69affC91Aecbc6DF6b9e) |
| HyperEVMRead | [`0x44911D93bA26DD28809193272A165E17b2cAd2f5`](https://hyperevmscan.io/address/0x44911D93bA26DD28809193272A165E17b2cAd2f5) |

[Factory creation](https://hyperevmscan.io/tx/0xf700bb57d85677026af04563b8b803cb016009fa3a640f5205092422ec86d8fe) · [Spot and margin connection](https://hyperevmscan.io/tx/0xfa5f3124e0b6cdf992dd7729ea957147c4739f6c37101c1f6200aecc2930e583)

> **Funding** · The addresses above are protocol contracts. Only fund a strategy wallet after checking its owner, instrument and intended action. Sending funds to a module can make them inaccessible.

## Build and test locally

Use the Node.js version in `.nvmrc`. Run these commands at the repository root without a signing key or environment file.

```sh
npm ci --ignore-scripts
npm run verify
npm run prepare:unified:999
npm run test:unified:package
node --test tests/block-mode.mjs tests/unified-markets.mjs
```

The preparation step creates local artifacts and an unconfigured manifest. It sends no transactions. The signing tool checks the manifest against the previously reviewed release and will reject this build. Keep the existing signing guard in place pending independent review.

The [mainnet verifier](scripts/verify-mainnet.mjs) requires the exact compiler output of the published release. Use the historical source revision for that check.

## How a strategy runs

1. **Prepare** a plan with exchange asset IDs, price conditions and one or more THEN actions. Use `count(owner)` and `predict(owner, index)` to resolve the next strategy address.
2. **Create** the strategy through the factory. Discover existing strategies with `strategies(owner, index)`. Each action wallet is bound to its instrument.
3. **Monitor** the current stage. A provider checks the caller, evaluates the conditions and simulates the action against current state.
4. **Reconcile** the HyperCore result before continuing. A successful EVM receipt alone cannot establish the fill quantity. Check partial fills and pending settlement before retrying.

## Fees and administration

| Recipient | Rate | Role |
| --- | ---: | --- |
| Protocol treasury | 0.035% | Receives the protocol share |
| Trigger provider | 0.015% | Receives the execution share |

For spot fills, the fee base is the asset spent. Buys use quote spent and sells use base filled. Settlement tracks the two recipients separately. The deployment record lists USDC at [`0xb88339CB7199b77E23DB6E890353E22632Ba630f`](https://hyperevmscan.io/address/0xb88339CB7199b77E23DB6E890353E22632Ba630f).

The deployer [`0xFeff4Af8E80Beefb8a59f3Dbc737d01F08A0B231`](https://hyperevmscan.io/address/0xFeff4Af8E80Beefb8a59f3Dbc737d01F08A0B231) was the initial owner and treasury. Read `owner()` and `treasury()` for current values. A treasury change requires the owner to call `proposeTreasury(next)` and the proposed recipient to call `acceptTreasury()`.

## Source guide

| Area | Start here |
| --- | --- |
| Deployment and strategy lifecycle | [Factory and strategy](contracts/unified/EavefiStrategyFactory.sol) · [Client](scripts/unified-client.mjs) |
| Markets and conditions | [Asset IDs](docs/V1-UNIFIED.md) · [Market reads](contracts/unified/CoreMarkets.sol) · [Conditions](contracts/unified/Conditions.sol) |
| Execution and settlement | [Spot](contracts/unified/UnifiedSpot.sol) · [Margin](contracts/unified/UnifiedMargin.sol) |
| Reproduction | [Build](scripts/unified-build.mjs) · [Package tests](tests/unified-package.mjs) · [Market tests](tests/unified-markets.mjs) |

Chain 998 releases, replay fixtures and earlier contracts are retained for regression testing. Use the chain 999 release record for mainnet integrations.
