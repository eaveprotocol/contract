# V1 HyperCore USDC wallets

Check the network, owner, factory and predicted wallet address before creating a wallet. Wait for confirmation before preparing a deposit. Use at most six USDC decimal places.

Compare both sides of the Core ledger before acknowledging a withdrawal. Acknowledging clears the pending request and does not prove settlement. See the [security review](V1-SECURITY.md).

```sh
npm ci --ignore-scripts
npm run test:v1
npm run --silent v1:wallet -- --artifacts > /tmp/eave-v1.json
npm run --silent v1:wallet -- --probe --owner 0x2222222222222222222222222222222222222222
```

```sh
npm run --silent v1:wallet -- --factory "$FACTORY" --owner "$OWNER" --create
npm run --silent v1:wallet -- --factory "$FACTORY" --owner "$OWNER"

npm run --silent v1:wallet -- --factory "$FACTORY" --owner "$OWNER" --deposit 2

npm run --silent v1:wallet -- --factory "$FACTORY" --owner "$OWNER" --withdraw 1 --source perps

npm run --silent v1:wallet -- --factory "$FACTORY" --owner "$OWNER" --receipt "$CORE_HASH"

npm run --silent v1:wallet -- --factory "$FACTORY" --owner "$OWNER" --ack 1
```
