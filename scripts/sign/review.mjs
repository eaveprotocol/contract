// Local signing helpers only accept read-only RPC calls.
import { strict as assert } from 'node:assert';
import { formatEther, getAddress, keccak256, toQuantity } from 'ethers';
import { network } from './network.mjs';

const isHash = x => typeof x === 'string' && /^0x[0-9a-f]{64}$/.test(x);
const allowed = new Set([
  'eth_chainId','eth_getBalance','eth_getCode','eth_getBlockByNumber','eth_blockNumber',
  'eth_getTransactionCount','eth_getTransactionReceipt','eth_getTransactionByHash','eth_call',
  'eth_estimateGas','eth_usingBigBlocks','eth_bigBlockGasPrice',
]);
let nextId = 0;
export function readOnly(chainId) {
  const { rpc } = network(chainId);
  return async function readRpc(method, params = []) {
    assert(allowed.has(method));
    const id = ++nextId;
    const response = await fetch(rpc, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    assert(response.ok, 'HyperEVM RPC HTTP ' + response.status);
    const data = await response.json();
    assert(data.id === id && data.jsonrpc === '2.0' && Object.hasOwn(data, 'result') && !data.error,
      method + ' query failed · ' + (data.error?.message ?? 'Check RPC response.'));
    return data.result;
  };
}

async function checkNonce(rpc, deployer, expected) {
  for (const tag of ['latest','pending']) {
    const count = await rpc('eth_getTransactionCount', [deployer, tag]);
    assert(BigInt(count) === BigInt(expected), 'Wallet nonce changed. Check pending transactions and prior deployments.');
  }
}

export async function receiptPair(rpc, hash) {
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

export async function readState(rpc, state, chainId) {
  assert.deepEqual(Object.keys(state).sort(), ['deployer','hashes','nonce']);
  const { hashes } = state;
  const deployer = getAddress(state.deployer);
  assert(Array.isArray(hashes) && hashes.length <= 5 && hashes.every(isHash) &&
    new Set(hashes).size === hashes.length, 'Check transaction hash.');
  const step = hashes.length;
  assert(state.nonce !== null || step === 0, 'Starting nonce required.');
  assert.equal(await rpc('eth_chainId', []), toQuantity(chainId));
  const nonce = state.nonce ?? Number(BigInt(await rpc('eth_getTransactionCount', [deployer,'latest'])));
  return { hashes, deployer, step, nonce };
}

export async function quote(rpc, result, chainId, deployments, adminCall) {
  const { step, nonce } = result;
  const deployer = deployments[0].request.from;
  const hex = toQuantity(chainId);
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
  assert.equal(await rpc('eth_chainId', []), hex);
  return { ...result, name: deployments[step]?.name ?? 'connect', dataHash: keccak256(data),
    address: to ?? deployments[step].address, balance: formatEther(balance),
    gasEstimate: toQuantity(estimate), baseFee: toQuantity(price), balanceWei: toQuantity(balance),
    estimated: formatEther(estimate * price), ceiling: formatEther(gas * maxFee),
    request: { ...call, chainId: hex, nonce: toQuantity(nonce + step), gas: toQuantity(gas),
      maxFeePerGas: toQuantity(maxFee), maxPriorityFeePerGas: '0x0' } };
}
