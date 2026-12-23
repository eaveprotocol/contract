// Testnet only. Public reads and transient constructor calls, never a signer or broadcast.
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { AbiCoder, ContractFactory, Interface, formatEther, formatUnits, getAddress, keccak256 } from 'ethers';
import { config } from '../lib/config.mjs';
import { display } from '../lib/decimal.mjs';
import { createNetwork, fresh, validAddress } from '../lib/network.mjs';
import { compile } from '../scripts/compile.mjs';
import { connect, readProbe } from './hyperevm.mjs';

const chain = config({ NODE_ENV: 'test', EAVE_NETWORK: 'testnet' });
// Public HYPE system address exercises non-empty spot balances without selecting a wallet.
const system = '0x2222222222222222222222222222222222222222';
const usdc = '0x2B3370eE501B4a559b57D449569354196457D8Ab';
const token = new Interface(['function balanceOf(address) view returns (uint256)']);
const create = ({ abi, bytecode }, ...args) => new ContractFactory(abi, bytecode).getDeployTransaction(...args);
const smallLimit = 3_000_000n;
const largeLimit = 30_000_000n;

export function walletAddress(value) {
  if (value === undefined) return null;
  assert.ok(validAddress(value), 'Expected a nonzero public 0x address');
  return getAddress(value);
}

export function quoteGas(units, smallPrice, largePrice) {
  const gas = BigInt(units);
  assert.ok(gas > 0n && gas <= largeLimit);
  const big = gas > smallLimit;
  const price = BigInt(big ? largePrice : smallPrice);
  assert.ok(price > 0n);
  return { gas: Number(gas), requiresBigBlocks: big, gasPriceWei: String(price), estimatedHype: formatEther(gas * price) };
}

async function balances(rpc, address, block) {
  const [native, bigBlocks, raw] = await Promise.all([
    rpc('eth_getBalance', [address, block]),
    rpc('eth_usingBigBlocks', [address]),
    rpc('eth_call', [{ to: usdc, data: token.encodeFunctionData('balanceOf', [address]) }, block]),
  ]);
  assert.equal(typeof bigBlocks, 'boolean');
  const [amount] = token.decodeFunctionResult('balanceOf', raw);
  return { address, gasHype: formatEther(native), usingBigBlocks: bigBlocks, erc20Usdc: formatUnits(amount, 6) };
}

export async function preflight(artifacts, address) {
  assert.equal(chain.chainId, 998);
  const rpc = await connect(chain);
  const source = address ?? system;
  const { HyperEVMRead, EavefiSequence, TestnetProbe } = artifacts;
  const markets = await readProbe(artifacts, rpc, chain.network, source);
  const tx = await create(TestnetProbe, source, usdc);
  const block = await rpc('eth_getBlockByNumber', ['latest', false]);
  fresh(Number(block.timestamp) * 1000, Date.now(), chain.maxAge);
  const call = (data) => rpc('eth_call', [{ data }, block.number]);
  const [raw, runtime, core, wallet] = await Promise.all([
    call(tx.data), call(HyperEVMRead.bytecode), createNetwork(chain).account(source),
    address ? balances(rpc, address, block.number) : null,
  ]);
  const snapshot = new Interface(HyperEVMRead.abi).getFunction('readFor').outputs[0];
  const [height, timestamp, frame, readGas, protocol, trigger, readerHash, sequenceBytes] =
    AbiCoder.defaultAbiCoder().decode(
      ['uint256', 'uint256', snapshot, 'uint256', 'uint256', 'uint256', 'bytes32', 'uint256'], raw,
    );
  assert.ok(height >= BigInt(block.number) && timestamp >= BigInt(block.timestamp) && timestamp <= BigInt(block.timestamp) + 5n);
  assert.equal(frame.observed, timestamp);
  assert.ok(frame.sequence > 0n && readGas > 0n && sequenceBytes > 0n);
  assert.equal(readerHash, keccak256(runtime));
  const [btc, , hype] = frame.markets;
  assert.ok(btc.mark > 0n && hype.bid > 0n && hype.mark > 0n && hype.spotAvailable);
  if (!address) assert.ok(hype.availableSpot > 0n, 'Expected positive system HYPE on testnet');
  // Two independent observations. A changed balance needs another run.
  assert.equal(display(hype.availableSpot), core.balances.HYPE.available, 'Spot changed or disagrees with L1Read');
  assert.equal((await rpc('eth_getBlockByNumber', [block.number, false])).hash, block.hash);
  fresh(Number(timestamp) * 1000, Date.now(), chain.maxAge);

  // For the isolated gas estimate only, the constructor checks code.length for the
  // reader and adapter. Use existing code as placeholders and never export this tx.
  const placeholder = await create(EavefiSequence, usdc, usdc, usdc, usdc);
  const [price, bigPrice, readerGas, sequenceGas] = await Promise.all([
    rpc('eth_gasPrice'), rpc('eth_bigBlockGasPrice'),
    rpc('eth_estimateGas', [{ data: HyperEVMRead.bytecode }]), rpc('eth_estimateGas', [placeholder]),
  ]);
  return {
    chainId: chain.chainId, observed: new Date(Number(timestamp) * 1000).toISOString(),
    evmBlock: Number(height), hyperCoreBlock: Number(frame.sequence), observedBlockGasLimit: Number(block.gasLimit),
    wallet, core: {
      source, systemReferenceOnly: !address, spotHype: display(hype.availableSpot), spotMatchesAccount: true,
      ...(address && { spotUsdc: core.balances.USDC.available, perpWithdrawable: core.withdrawable,
        orders: core.orders, positions: core.positions }),
    },
    markets, readerHash, sequenceRuntimeBytes: Number(sequenceBytes),
    btcMarkHypeTradeFieldsReadGas: Number(readGas),
    royaltyCalculation: { token: usdc, notionalUsd: '10', protocolUsdc: formatUnits(protocol, 6), triggerUsdc: formatUnits(trigger, 6) },
    estimates: {
      reader: quoteGas(readerGas, price, bigPrice),
      sequenceWithPlaceholderAddresses: quoteGas(sequenceGas, price, bigPrice),
    },
    mode: 'eth_call and eth_estimateGas only', executionAdapter: 'disabled', transactionsSent: 0, ordersSent: 0,
  };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { address: { type: 'string' } } });
  const address = walletAddress(values.address);
  const artifacts = compile(true, { testnetProbe: true, log: console.error });
  console.log(JSON.stringify(await preflight(artifacts, address), null, 2));
}
