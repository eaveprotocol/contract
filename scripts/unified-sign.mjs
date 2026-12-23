// Local server only reads RPC. Signed block preferences go directly from the browser to Hyperliquid.
import { strict as assert } from 'node:assert';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { formatEther, getAddress, keccak256, toQuantity } from 'ethers';
import { contracts, prepare, inventory } from './unified-mainnet.mjs';
import { unifiedPins } from './unified-pins.mjs';
import { localChain } from './local-chain.mjs';
import { checkRegistry, preflight, verifyCreation, verifyRuntime } from './unified-check-999.mjs';
import artifacts from '../dist/unified/contracts.json' with { type: 'json' };
import pins from '../dist/unified/pins.json' with { type: 'json' };
import manifest from '../dist/unified-999/manifest.json' with { type: 'json' };

assert.deepEqual(pins, unifiedPins(artifacts));
assert.deepEqual(manifest.artifacts, inventory(artifacts, pins));
assert(!artifacts.UnifiedSpot.abi.some(x => x.name === 'releaseShare'));
const isHash = x => typeof x === 'string' && /^0x[0-9a-f]{64}$/.test(x);
const allowed = new Set([
  'eth_chainId','eth_getBalance','eth_getCode','eth_getBlockByNumber','eth_blockNumber',
  'eth_getTransactionCount','eth_getTransactionReceipt','eth_getTransactionByHash','eth_call',
  'eth_estimateGas','eth_usingBigBlocks','eth_bigBlockGasPrice',
]);
let nextId = 0;
export async function readRpc(method, params = []) {
  assert(allowed.has(method));
  const id = ++nextId;
  const response = await fetch('https://rpc.hyperliquid.xyz/evm', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  assert(response.ok, 'HyperEVM RPC HTTP ' + response.status);
  const data = await response.json();
  assert(data.id === id && data.jsonrpc === '2.0' && Object.hasOwn(data, 'result') && !data.error,
    method + ' query failed · ' + (data.error?.message ?? 'Check RPC response.'));
  return data.result;
}

async function checkNonce(rpc, deployer, expected) {
  for (const tag of ['latest','pending']) {
    const count = await rpc('eth_getTransactionCount', [deployer, tag]);
    assert(BigInt(count) === BigInt(expected), 'Wallet nonce changed. Check pending transactions and prior deployments.');
  }
}

async function receiptPair(rpc, hash) {
  const receipt = await rpc('eth_getTransactionReceipt', [hash]);
  assert(receipt, 'Receipt pending. Check later without resending.');
  assert(receipt.status === '0x1', 'Transaction failed. Check wallet history.');
  const tx = await rpc('eth_getTransactionByHash', [hash]);
  const block = await rpc('eth_getBlockByNumber', [receipt.blockNumber, false]);
  assert(tx && block && tx.hash === hash && receipt.transactionHash === hash &&
    tx.blockHash === block.hash && receipt.blockHash === block.hash && tx.blockNumber === block.number &&
    receipt.blockNumber === block.number, 'Transaction and block mismatch.');
  return { tx, receipt };
}

export async function review(rpc, state) {
  assert.deepEqual(Object.keys(state).sort(), ['deployer','hashes','nonce']);
  const { hashes } = state;
  const deployer = getAddress(state.deployer);
  assert(Array.isArray(hashes) && hashes.length <= 5 && hashes.every(isHash) &&
    new Set(hashes).size === hashes.length, 'Check transaction hash.');
  const step = hashes.length;
  assert(state.nonce !== null || step === 0, 'Starting nonce required.');
  assert.equal(await rpc('eth_chainId', []), '0x3e7');
  const nonce = state.nonce ?? Number(BigInt(await rpc('eth_getTransactionCount', [deployer,'latest'])));
  const config = { chainId: 999, deployer, admin: deployer, nonce };
  const { binding, deployments, adminCall } = await prepare(config, artifacts);
  const result = { nonce, step, binding, request: null, verified: null };
  if (step === 0) await preflight(rpc, config, artifacts);
  if (step < 4) {
    for (const [i, hash] of hashes.entries()) {
      const { tx, receipt } = await receiptPair(rpc, hash);
      const item = deployments[i];
      verifyCreation(item, receipt, tx, hash);
      const pin = item.name === 'HyperEVMRead' ? pins.reader : pins[item.name];
      verifyRuntime(await rpc('eth_getCode', [item.address, 'latest']), pin);
    }
    const target = deployments[step].address;
    assert.equal(await rpc('eth_getCode', [target,'latest']), '0x', 'Address already deployed.');
    assert.equal(BigInt(await rpc('eth_getTransactionCount',[target,'latest'])), 0n);
  } else {
    const receipts = Object.fromEntries(contracts.map((name, i) => [name, hashes[i]]));
    if (step === 5) {
      const { tx, receipt } = await receiptPair(rpc, hashes[4]);
      assert(getAddress(tx.from) === deployer && getAddress(receipt.from) === deployer &&
        getAddress(tx.to) === binding.factory && getAddress(receipt.to) === binding.factory &&
        tx.input === adminCall.data && BigInt(tx.value) === 0n && BigInt(tx.chainId) === 999n &&
        BigInt(tx.nonce) === BigInt(nonce + 4), 'Module connection differs from plan.');
      result.verified = await checkRegistry(rpc, config, receipts, artifacts, pins, true);
      return result;
    }
    const checked = await checkRegistry(rpc, config, receipts, artifacts, pins, false);
    assert.deepEqual(checked.adminCall, adminCall);
  }
  // A wallet must opt in on HyperCore before the large CREATE transactions.
  const bigBlocks = await rpc('eth_usingBigBlocks', [deployer]);
  assert.equal(typeof bigBlocks, 'boolean');
  if (!bigBlocks) return { ...result, needsBigBlocks: true };
  await checkNonce(rpc, deployer, nonce + step);
  const { from, to, data, value } = step === 4 ? adminCall : deployments[step].request;
  const call = { from, ...(to ? { to } : {}), data, value };
  const estimate = BigInt(await rpc('eth_estimateGas', [call]));
  const gas = (estimate * 120n + 99n) / 100n;
  const price = BigInt(await rpc('eth_bigBlockGasPrice', []));
  const maxFee = (price * 125n + 99n) / 100n;
  assert(estimate > 0n && gas <= 30000000n && price > 0n, 'Check gas estimate.');
  const balance = BigInt(await rpc('eth_getBalance', [deployer,'latest']));
  assert(balance >= gas * maxFee, 'Insufficient HYPE for transaction gas.');
  await checkNonce(rpc, deployer, nonce + step);
  assert.equal(await rpc('eth_chainId', []), '0x3e7');
  return { ...result, name: contracts[step] ?? 'connect', dataHash: keccak256(data),
    address: to ?? deployments[step].address, balance: formatEther(balance),
    gasEstimate: toQuantity(estimate), baseFee: toQuantity(price), balanceWei: toQuantity(balance),
    estimated: formatEther(estimate * price), ceiling: formatEther(gas * maxFee),
    request: { ...call, chainId: '0x3e7', nonce: toQuantity(nonce + step), gas: toQuantity(gas),
      maxFeePerGas: toQuantity(maxFee), maxPriorityFeePerGas: '0x0' } };
}

function buildWallet() {
  const { buildSync } = createRequire(import.meta.url)('esbuild');
  return buildSync({
    entryPoints: [fileURLToPath(new URL('./sign/wallet.js', import.meta.url))],
    bundle:true, write:false, platform:'browser', target:'es2022', format:'esm', charset:'utf8',
  }).outputFiles[0].contents;
}

export function localServer(rpc = readRpc, walletCode = buildWallet(), devnet = localChain()) {
  const files = new Map([['/', ['index.html','text/html']],
    ['/style.css', ['style.css','text/css']]]);
  const server = createServer(async (req, res) => {
    const host = '127.0.0.1:' + server.address().port;
    const origin = 'http://' + host;
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self' https://api.hyperliquid.xyz/exchange; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy','same-origin');
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin))
      return res.writeHead(403).end();
    try {
      if (req.method === 'GET' && req.url === '/wallet.js')
        return res.writeHead(200, { 'Content-Type':'text/javascript; charset=utf-8' }).end(walletCode);
      if (req.method === 'GET' && files.has(req.url)) {
        const [file, type] = files.get(req.url);
        const data = readFileSync(new URL('./sign/' + file, import.meta.url));
        return res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' }).end(data);
      }
      if (!['/review','/block-mode','/local-chain'].includes(req.url) || req.method !== 'POST' || req.headers.origin !== origin ||
          req.headers['content-type'] !== 'application/json') return res.writeHead(403).end();
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        assert(body.length <= 1024);
      }
      const input = JSON.parse(body);
      if (req.url === '/local-chain') {
        assert.deepEqual(input, {});
        const info = await devnet.open();
        return res.writeHead(200, { 'Content-Type':'application/json' }).end(JSON.stringify(info));
      }
      if (req.url === '/block-mode') {
        assert.deepEqual(Object.keys(input), ['deployer']);
        assert.equal(await rpc('eth_chainId', []), '0x3e7');
        const enabled = await rpc('eth_usingBigBlocks', [getAddress(input.deployer)]);
        assert.equal(typeof enabled, 'boolean');
        return res.writeHead(200, { 'Content-Type':'application/json' }).end(JSON.stringify({enabled}));
      }
      const reviewResult = await review(rpc, input);
      res.writeHead(200, { 'Content-Type':'application/json' }).end(JSON.stringify(reviewResult));
    } catch (error) {
      const reason = error.message.split('\n')[0];
      const tips = new Map([
        ['Inactive Core account','Activate wallet on HyperCore first.'],
        ['No deployment gas funds','No HYPE for gas in HyperEVM wallet.'],
        ['Deployer nonce changed','Nonce changed. Check wallet history and prior deployments.'],
        ['Expected a direct EOA deployer','Connect an EOA without code.'],
        ['Unsafe or testnet deployer','Reserved and prior testnet accounts are unsupported.'],
        ['fetch failed','Cannot reach HyperEVM RPC. Check network.'],
      ]);
      const message = tips.get(reason) ?? (error.generatedMessage ?
        'Unexpected deployment. Check address and network.' : reason);
      res.writeHead(400, { 'Content-Type':'application/json' }).end(JSON.stringify({ error: message.slice(0,240) }));
    }
  });
  server.once('close', devnet.close);
  return server;
}

export function launch(walletCode) {
  process.once('SIGINT', () => process.exit(130));
  process.once('SIGTERM', () => process.exit(143));
  localServer(readRpc, walletCode).listen(18799, '127.0.0.1', () => console.log('Eavefi V1 · http://127.0.0.1:18799/'));
}
if (import.meta.main) launch();
