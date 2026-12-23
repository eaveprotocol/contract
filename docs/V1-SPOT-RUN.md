# V1 spot testnet execution record

HyperEVM 998 and HyperCore testnet, 19 December 2026. The owner and authorized trigger were the same disposable test account. Each order had a separate funded wallet. The sell used existing HYPE.

| Trade | Size | Price | Gross USDC | HyperCore fee | Protocol USDC | Trigger USDC |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| [Buy](https://app.hyperliquid-testnet.xyz/explorer/tx/0x5c89f77ffcfa567e5e030430e22c730000c50f6597fd75500052a2d2bbfe3069) | 0.12 | 133.99 | 16.0788 | 0.000084 HYPE | 0.005627 | 0.002411 |
| [Sell](https://app.hyperliquid-testnet.xyz/explorer/tx/0x3efe029cb5ec2dee40770430e22fae0000391a8250ef4cc0e2c6adef74e007d8) | 0.12 | 90.003 | 10.80036 | 0.00756025 USDC | 0.003780 | 0.001620 |

The spread cost 5.27844 test USDC before fees. Activation cost 2 test USDC in total. We moved 0.001 test HYPE from the owner’s Core account to the same address on HyperEVM for gas. Across the transactions below, gas cost 0.00162622295 test HYPE. Both wallets ended empty, the fee allowance was zero and both reservations were released.

## HyperCore returns to the owner

- [0.119916 HYPE](https://app.hyperliquid-testnet.xyz/explorer/tx/0x6d2d062774a768cc6ea60430e2340a0000681e0d0faa879e10f5b17a33ab42b7) from `0x2596310f6a1c14b654bfbd7430716b61b75f01c4` to `0x8aa81cca514caaf9ac9167683d0218a11439fd52`
- [1.9212 USDC](https://app.hyperliquid-testnet.xyz/explorer/tx/0x70207edcd6a0b438719a0430e234aa00005b96c271a3d30a13e92a2f95a48e23) from `0x2596310f6a1c14b654bfbd7430716b61b75f01c4` to `0x8aa81cca514caaf9ac9167683d0218a11439fd52`
- [11.79279975 USDC](https://app.hyperliquid-testnet.xyz/explorer/tx/0x4d86c3dff80512204f000430e235780000c1dbc5930830f2f14f6f32b708ec0a) from `0x61e73d096143f6f734dbfc5ac0de1a0d804b141f` to `0x8aa81cca514caaf9ac9167683d0218a11439fd52`

## HyperEVM receipts

Query `eth_getTransactionReceipt` with each hash on `https://rpc.hyperliquid-testnet.xyz/evm`. Wallet 0 executed the buy and wallet 1 executed the sell. The gas transfer funded the test treasury’s claim.

| Action | Block | Gas used | Transaction hash |
| --- | ---: | ---: | --- |
| deploy | 72691883 | 9515451 | `0x659ade30ed8665631e731faa5eceeefcf4142b8db42481fdb616fd5bb6510386` |
| create0 | 72691911 | 918907 | `0x6ea6372c2278f75532bd034a5db0c6c770ae564be3e278971dc579f198d0b305` |
| create1 | 72691916 | 901807 | `0xd8692ce3993ae197c22334d7995c94b84040c15b48a3b78b7d6cabfccbdd385c` |
| approve-buy | 72691966 | 55425 | `0x97f9a96ee04f9557c603d2930f424ce71139ab0cc9872fabce0daa2011c7a7d6` |
| register-buy | 72691970 | 549704 | `0xfe34992ecb3457a51c27af17d0dd4f2d12123c4b0400405facd18316dd86ee67` |
| execute-buy | 72691991 | 606421 | `0x38efcf8f12ee762100d8a0cba67d03d4573a13e99da0a9950942e31a5eb4db5f` |
| settle-buy | 72692015 | 227954 | `0xc823eb17b3d1dc97ea003a0fdb716818c15644ac06abb34ee92bcebae74e4ad5` |
| release-buy | 72692021 | 103103 | `0xee1f85ae1f963180b22bdde6c5fbabc5e5b52af4f6f02e6a21cf41cbd603f432` |
| approve-sell | 72692030 | 55425 | `0x601edaf99008d933e75161735f18bcf934e4630c05cc048d286edb9f86d0bb61` |
| register-sell | 72692034 | 549692 | `0xb6435899c48c0545f829a9ade278e0ad2d0c216c649ab72f52a3fc7b96feca9d` |
| execute-sell | 72692042 | 567036 | `0xd9fb9cc71ccdf310b0ff70b209de2adbafdd098884e38888abb36cd2b0de0c45` |
| settle-sell | 72692050 | 193758 | `0xee1058cc3bc59ce93c82d65b6b9c86ed3470aa711b060ccff598fae3906cfb1a` |
| release-sell | 72692087 | 103115 | `0x0a4fdb57c425a613dd3a9a53ff5affa694f6229f3d39878b4ea90e109266148d` |
| withdraw-0-1105 | 72692110 | 69459 | `0xea395a5f256b38831431b8fedeaed5be8693e274ff6fc5e10d9af9e266efb20f` |
| withdraw-0-1105-ack | 72692116 | 31200 | `0xd8544bc42146fb8b3eeba778932691c25897bf8d6cb304d6ff7ad6b1ca811c5b` |
| withdraw-0-0 | 72692121 | 69419 | `0x5074439e97375b0ad96271c15a2ea9bb27cea26ae7e3e046318eafa9d49b14a4` |
| withdraw-0-0-ack | 72692129 | 31200 | `0x4d5c8ab01f0b89d54976eebcb4719daaf4abe23fca9bf9a75cc17a77beb7f0e9` |
| withdraw-1-0 | 72692135 | 69419 | `0x24c5b8528018df5bf96e74c5b8463ee2ba462d931b4c1bded7b6283d9c886a7b` |
| withdraw-1-0-ack | 72692209 | 31200 | `0xb8a2449d6d6c5496c0e492a9132b5a6e2ef4655b865c58fd8f627bd73c6ff98a` |
| claim | 72692213 | 58975 | `0xbcd7fb18076bf556471f54c2cfddbc26f471f57fa11a0f17a8e41486ed6bd030` |
| gas | 72692217 | 21000 | `0x4425a52c64f7afbd30b865470681689a67af63ee620e641ff60601f14c0f6320` |
| treasury | 72692259 | 54175 | `0xb51d2e82f10cd1f578a0d7d7a519d9b55c8f702e0e1c2b3e3ffb5e634850e97f` |
