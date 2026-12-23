// Explicit post-deployment read-only gate. Never called by the build.
// The same direct CREATE sequence and public inputs must reproduce every byte.
import { strict as assert } from 'node:assert';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { AbiCoder, Interface, ZeroAddress, getAddress, sha256, zeroPadValue } from 'ethers';
import { contracts, feeToken, inventory, prepare } from './unified-mainnet.mjs';
import { inspectDeployment } from './unified-client.mjs';
import { unifiedPins } from './unified-pins.mjs';

const read = (path) => JSON.parse(readFileSync(path));
const lower = (x) => getAddress(x).toLowerCase();
const coder = AbiCoder.defaultAbiCoder();
export function verifyCreation(item, receipt, tx, hash) {
  assert(/^0x[0-9a-f]{64}$/.test(hash));
  assert(receipt.status === '0x1' && receipt.transactionHash === hash && tx.hash === hash);
  assert(receipt.blockHash === tx.blockHash && receipt.blockNumber === tx.blockNumber);
  assert(tx.to === null && receipt.to === null && BigInt(tx.value) === 0n);
  assert.equal(getAddress(receipt.contractAddress), item.address);
  assert.equal(getAddress(tx.from), item.request.from);
  assert.equal(getAddress(receipt.from), item.request.from);
  assert.equal(BigInt(tx.chainId), 999n);
  assert.equal(BigInt(tx.nonce), BigInt(item.request.nonce));
  assert.equal(tx.input, item.request.data);
}
export function verifyRuntime(code, pin, controller) {
  assert(/^0x(?:[0-9a-f]{2})+$/.test(code));
  const bytes = Buffer.from(code.slice(2), 'hex');
  for (const [pos, len] of pin.ranges) {
    assert(len === 32 && pos >= 0 && pos + len <= bytes.length);
    if (controller)
      assert.equal('0x' + bytes.toString('hex', pos, pos + len), zeroPadValue(controller, 32).toLowerCase());
    bytes.fill(0, pos, pos + len);
  }
  assert.equal(sha256(bytes), '0x' + pin.sha256);
  return sha256(code);
}

// Check only public inputs. No deployment, gas spending or wallet access.
export async function preflight(rpc, input, a) {
  const { config, binding } = await prepare(input, a);
  assert.equal(await rpc('eth_chainId', []), '0x3e7');
  const tag = await rpc('eth_blockNumber', []);
  const block = () => rpc('eth_getBlockByNumber', [tag, false]);
  const head = await block();
  assert(head.number === tag && /^0x[0-9a-f]{64}$/.test(head.hash));
  for (const at of [tag, 'pending'])
    assert.equal(
      BigInt(await rpc('eth_getTransactionCount', [config.deployer, at])),
      BigInt(config.nonce),
      'Deployer nonce changed',
    );
  assert.equal(await rpc('eth_getCode', [config.deployer, tag]), '0x', 'Expected a direct EOA deployer');
  for (const address of Object.values(binding)) {
    assert.equal(await rpc('eth_getCode', [address, tag]), '0x', 'Occupied deployment address');
    assert.equal(BigInt(await rpc('eth_getTransactionCount', [address, tag])), 0n, 'Address nonce in use');
  }
  for (const address of [feeToken, '0x3333333333333333333333333333333333333333'])
    assert(/^0x(?:[0-9a-f]{2})+$/.test(await rpc('eth_getCode', [address, tag])));
  const call = (to, data) => rpc('eth_call', [{ to, data }, tag]);
  assert.equal(await call(feeToken, '0x313ce567'), coder.encode(['uint8'], [6]));
  for (const account of new Set([config.treasury, config.deployer]))
    assert.equal(
      await call('0x0000000000000000000000000000000000000810', coder.encode(['address'], [account])),
      coder.encode(['bool'], [true]),
      'Inactive Core account',
    );
  const balance = BigInt(await rpc('eth_getBalance', [config.deployer, tag]));
  assert(balance > 0n, 'No deployment gas funds');
  assert.equal((await block()).hash, head.hash);
  assert.equal(await rpc('eth_chainId', []), '0x3e7');
  return { checkedAt: tag, blockHash: head.hash, balanceWei: String(balance), binding };
}

export async function checkRegistry(rpc, input, hashes, a, pins, connected) {
  assert.equal(await rpc('eth_chainId', []), '0x3e7');
  const { config, binding, deployments, adminCall } = await prepare(input, a);
  assert.deepEqual(Object.keys(hashes).sort(), [...contracts].sort());
  const tag = await rpc('eth_blockNumber', []);
  const block = (height) => rpc('eth_getBlockByNumber', [height, false]);
  const head = await block(tag);
  assert(head.number === tag && /^0x[0-9a-f]{64}$/.test(head.hash));
  const { factory, reader, impl, market, margin, spot } = binding;
  let fromBlock;
  for (const d of deployments) {
    const hash = hashes[d.name];
    const receipt = await rpc('eth_getTransactionReceipt', [hash]);
    const tx = await rpc('eth_getTransactionByHash', [hash]);
    verifyCreation(d, receipt, tx, hash);
    assert(BigInt(tx.blockNumber) <= BigInt(tag) && (await block(tx.blockNumber)).hash === tx.blockHash);
    if (d.address === factory) fromBlock = Number(BigInt(tx.blockNumber));
  }
  assert(Number.isSafeInteger(fromBlock) && fromBlock > 0);
  const runtime = {};
  for (const [to, name] of [
    [reader, 'reader'],
    [factory, 'EavefiStrategyFactory'],
    [spot, 'UnifiedSpot'],
    [margin, 'UnifiedMargin'],
    [impl, 'EavefiStrategy'],
    [market, 'UnifiedMarket'],
  ]) {
    const code = await rpc('eth_getCode', [to, tag]);
    runtime[lower(to)] = verifyRuntime(code, pins[name], to === market ? spot : undefined);
  }
  const call = (to, data) => rpc('eth_call', [{ to, data }, tag]);
  const checkView = async (to, name, method, value) => {
    const abi = new Interface(a[name].abi);
    assert.equal(
      await call(to, abi.encodeFunctionData(method)),
      abi.encodeFunctionResult(method, [value]),
      method,
    );
  };
  for (const [method, value] of Object.entries({
    reader,
    implementation: impl,
    deploymentBlock: fromBlock,
    owner: config.admin,
    treasury: config.treasury,
    pendingTreasury: ZeroAddress,
    pendingOwner: ZeroAddress,
    spot: connected ? spot : ZeroAddress,
    margin: connected ? margin : ZeroAddress,
  })) {
    await checkView(factory, 'EavefiStrategyFactory', method, value);
  }
  for (const [to, name] of [
    [impl, 'EavefiStrategy'],
    [spot, 'UnifiedSpot'],
    [margin, 'UnifiedMargin'],
  ])
    await checkView(to, name, 'registry', factory);
  await checkView(spot, 'UnifiedSpot', 'market', market);
  await checkView(market, 'UnifiedMarket', 'owner', factory);
  await checkView(margin, 'UnifiedMargin', 'feeToken', feeToken);
  await checkView(margin, 'UnifiedMargin', 'feePayer', factory);
  await checkView(margin, 'UnifiedMargin', 'treasury', config.treasury);
  assert.equal(await call(feeToken, '0x313ce567'), coder.encode(['uint8'], [6]));
  assert.equal(
    await call('0x0000000000000000000000000000000000000810', coder.encode(['address'], [config.treasury])),
    coder.encode(['bool'], [true]),
  );
  const readPrices = new Interface(a.EavefiStrategyFactory.abi);
  const data = readPrices.encodeFunctionData('prices', [[0, 1, 159, 5, 10107], [3, 3, 3, 3, 2]]);
  const [height, observed, quotes] = readPrices.decodeFunctionResult('prices', await call(factory, data));
  assert(height > 0n && observed > 0n && quotes.length === 5);
  for (const [i, [mark, bid, ask]] of quotes.entries())
    assert((i === 4 ? mark === 0n : mark > 0n) && bid > 0n && ask > bid);
  const mainnet = { chainId: 999, factory, fromBlock, runtime };
  if (connected) {
    const bound = await inspectDeployment(
      { request: ({ method, params }) => rpc(method, params) },
      factory,
      { ...pins, mainnet },
      999,
    );
    for (const [key, value] of Object.entries(binding))
      assert.equal(bound[key === 'factory' ? 'root' : key], value, key);
  } else {
    const { from, to, data, value } = adminCall;
    assert.equal(await rpc('eth_call', [{ from, to, data, value }, tag]), '0x');
  }
  assert.equal((await block(tag)).hash, head.hash);
  assert.equal(await rpc('eth_chainId', []), '0x3e7');
  return connected ? { ...pins, mainnet } : { checkedAt: tag, adminCall };
}

if (import.meta.main) {
  const [mode, file, receipts, ...extra] = process.argv.slice(2);
  const pre = mode === 'preflight';
  assert(
    file &&
      !extra.length &&
      (pre ? !receipts : receipts && ['before-connect', 'after-connect'].includes(mode)),
  );
  const connected = mode === 'after-connect';
  const output =
    'dist/unified-999/' + (pre ? 'preflight.json' : connected ? 'verified-pins.json' : 'connect.json');
  for (const name of ['verified-pins.json', 'connect.json', ...(pre ? ['preflight.json'] : [])])
    rmSync('dist/unified-999/' + name, { force: true });
  const a = read('dist/unified/contracts.json'),
    pins = read('dist/unified/pins.json');
  assert.deepEqual(pins, unifiedPins(a));
  assert.deepEqual(inventory(a, pins), read('dist/unified-999/manifest.json').artifacts);
  const config = read(file);
  const { adminCall, ...unsigned } = await prepare(config, a);
  assert.deepEqual(unsigned, read('dist/unified-999/unsigned.json'));
  let id = 0;
  const rpc = async (method, params) => {
    assert(
      [
        'eth_getBalance',
        'eth_getTransactionCount',
        'eth_chainId',
        'eth_blockNumber',
        'eth_getBlockByNumber',
        'eth_getCode',
        'eth_call',
        'eth_getTransactionByHash',
        'eth_getTransactionReceipt',
      ].includes(method),
    );
    const requestId = ++id;
    const response = await fetch('https://rpc.hyperliquid.xyz/evm', {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(15000),
      body: JSON.stringify({ id: requestId, jsonrpc: '2.0', method, params }),
    });
    assert(response.ok);
    const reply = await response.json();
    assert(reply.jsonrpc === '2.0' && reply.id === requestId && !reply.error && reply.result != null, method);
    return reply.result;
  };
  const result = pre
    ? await preflight(rpc, config, a)
    : await checkRegistry(rpc, config, read(receipts), a, pins, connected);
  writeFileSync(output, JSON.stringify(result, null, 2) + '\n');
  console.log('Read-only verification passed', output);
}
