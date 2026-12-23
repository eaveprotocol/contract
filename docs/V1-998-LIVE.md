# V1 testnet evidence

On 2026-12-20 UTC the test environment covered HYPE/USDC spot and HYPE perpetual orders on HyperEVM 998. See [deployment inputs](../releases/v1-998-72740804.json), [order evidence](../releases/v1-998-evidence.json) and [separate ZRO tests](V1-ZRO-998.md). The provider ran in the same environment. This was an internal test.

```sh
npm run test:live:998
node scripts/v1-deployment.mjs verify releases/v1-998-72740804.json
```
