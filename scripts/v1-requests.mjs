import {chain as networkId,net} from './v1-network.mjs';
import { AbiCoder, getBytes, hexlify, ContractFactory, Interface, ZeroAddress, formatUnits, getAddress, getCreate2Address, keccak256, parseUnits } from 'ethers';
import { verifyProxy } from './v1-integrity.mjs';
import { snapshot } from './v1-rpc.mjs';
import { depositAction } from './v1-deposit.mjs';
import { checkReceipt } from './v1-receipt.mjs';

const help = 'Check wallet address and USDC amount with up to six decimals.';

function address(input) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(input) || input === ZeroAddress) throw Error(help);
  return getAddress(input);
}

// Verify the deployed code independently of getters supplied by an untrusted address.
// Solidity patches only the two immutable addresses into the wallet runtime.
function checkWalletCode(code, artifact, owner, factory) {
  if (code.length !== artifact.runtime.length || !/^0x[0-9a-f]+$/i.test(code))
    throw Error('V1 wallet code mismatch.');
  const expected = getBytes(artifact.runtime);
  const fields = new Map([['owner', owner], ['factory', factory]]);
  for (const [id, group] of Object.entries(artifact.immutableReferences)) {
    const name = artifact.immutableNames[id], value = fields.get(name);
    if (!value || !group.length) throw Error('Check wallet immutable addresses.');
    fields.delete(name);
    for (const { start, length } of group) {
      if (length !== 32 || start < 0 || start + length > expected.length) throw Error('Check wallet immutable addresses.');
      expected.set(getBytes(value), start + 12);
    }
  }
  if (fields.size || hexlify(expected) !== code.toLowerCase()) throw Error('V1 wallet code mismatch.');
}

export async function prepareRequest(mode, v, { artifacts, rpc, now = Date.now, info, invalid = help }) {
  if (!['inspect','status','create','probe','deposit','withdraw','ack','receipt'].includes(mode) ||
      (mode === 'withdraw' && !['spot','perps'].includes(v.source))) throw Error(invalid);
  const help = invalid;
  const owner = address(v.owner);
  if (v.probe && (v.factory !== undefined || v.current !== undefined)) throw Error(help);
  const factory = v.probe ? undefined : address(v.factory);
  let amount;
  if (mode === 'withdraw' || mode === 'deposit') {
    if (!/^(0|[1-9]\d{0,11})(\.\d{1,6})?$/.test(v[mode])) throw Error(help);
    amount = parseUnits(v[mode], 6);
    if (amount === 0n || amount * 100n >= 2n ** 64n) throw Error(help);
  }
  if (mode === 'ack' && (!/^[1-9]\d{0,19}$/.test(v.ack) || BigInt(v.ack) >= 2n ** 64n)) throw Error(help);
  if (mode === 'receipt' && !/^0x[0-9a-fA-F]{64}$/.test(v.receipt)) throw Error(help);
  const { EavefiCoreWalletFactoryV1: F, EavefiCoreWalletV1: W, EavefiCoreWalletFactory: V, EavefiCoreWalletFactoryProxy: P } = typeof artifacts === "function" ? artifacts() : artifacts;
  const chain = await snapshot(owner, { rpc, now });
  const { block, call, code, checkFresh, read } = chain;
  const result = { network: net, chainId: networkId, block, mode, owner, factory, broadcast: false };

  if (v.probe) {
    // Constructor-only eth_call. The simulated addresses never accept real deposits.
    const tx = await new ContractFactory(W.abi, W.bytecode).getDeployTransaction(owner);
    if (await call({ data: F.bytecode }) !== F.runtime) throw Error('Factory creation simulation failed');
    const runtime = await call({ from: owner, data: tx.data });
    checkWalletCode(runtime, W, owner, owner);
    checkFresh();
    return { ...result, constructorSimulation: true };
  }

  // Direct creation and owner-signed usdSend need the same personal account.
  // Never apply this admission check to existing wallet inspections or exits.
  if (['create', 'deposit'].includes(mode) && await code(owner) !== '0x')
    throw Error('Creation and deposits require a personal wallet with direct signing.');
  const deployed = await code(factory);
  const proxy = deployed === P.runtime;
  if (!proxy && (deployed !== F.runtime || v.current !== undefined)) throw Error('V1 factory code mismatch.');
  const f = new Interface(F.abi), w = new Interface(W.abi);
  // An upgrade cannot prevent a user from accessing an existing immutable wallet.
  // For exits derive the address independently and validate the wallet byte-for-byte below.
  const direct = proxy && !['create', 'deposit'].includes(mode) && v.current === undefined;
  if (proxy && !direct) {
    result.implementation = await verifyProxy(chain, factory, v.current === undefined ? V : v.current);
  }
  const salt = keccak256(AbiCoder.defaultAbiCoder().encode(['uint256', 'address'], [networkId, owner]));
  const init = await new ContractFactory(W.abi, W.bytecode).getDeployTransaction(owner);
  const expectedWallet = getCreate2Address(factory, salt, keccak256(init.data));
  const wallet = direct ? expectedWallet : (await read(factory, f, 'walletOf', [owner]))[0];
  if (direct) result.directWalletCheck = true;
  async function unsigned(to, iface, method, params = []) {
    const tx = { from: owner, to, data: iface.encodeFunctionData(method, params) };
    const output = await call(tx);
    const expected = iface.encodeFunctionResult(method, method === 'create' ? [expectedWallet] : []);
    if (output.toLowerCase() !== expected) throw Error('V1 transaction simulation mismatch.');
    checkFresh();
    return { ...tx, chainId: networkId };
  }
  if (mode === 'inspect' && (wallet === ZeroAddress || (direct && await code(wallet) === '0x'))) {
    checkFresh();
    return { ...result, wallet: null };
  }
  if (mode === 'create') {
    if (wallet !== ZeroAddress) throw Error('Owner already has a wallet.');
    return { ...result, predicted: expectedWallet, transaction: await unsigned(factory, f, 'create') };
  }
  if (wallet === ZeroAddress) throw Error('No wallet found. Check after creation confirms.');
  if (wallet !== expectedWallet) throw Error('Wallet differs from factory and owner prediction.');
  const runtime = await code(wallet);
  if (runtime === '0x') throw Error('No wallet found. Check after creation confirms.');
  checkWalletCode(runtime, W, owner, factory);
  const view = (name, ...args) => read(wallet, w, name, args);
  const [[user], [parent], balances, pending, [nextId]] = await Promise.all([
    view('owner'), view('factory'), view('balances'), view('pending'), view('nextId'),
  ]);
  if (user !== owner || parent !== factory) throw Error('Owner and factory linkage mismatch.');
  const usdc = value => formatUnits(value, 6);
  Object.assign(result, {
    wallet, coreBlock: String(balances.coreBlock), ownerActive: balances.ownerActive,
    walletActive: balances.walletActive, perpsWithdrawable: usdc(balances.perpsE6), spotAvailable: usdc(balances.spotE6),
    nextId: String(nextId), pending: pending.id === 0n ? null : {
      id: String(pending.id), source: pending.fromSpot ? 'spot' : 'perps',
      amount: usdc(pending.amountE6), coreBlock: String(pending.coreBlock),
    },
  });
  if (mode === 'receipt') {
    result.receipt = await checkReceipt({ owner, wallet, hash: v.receipt }, { now, info });
    result.warning = 'Transfer confirmed on Core ledger. Withdrawal request ID is not linked automatically.';
  }
  if (['deposit', 'withdraw'].includes(mode) && result.pending)
    throw Error('Check previous Core withdrawal first.');
  if (mode === 'deposit') {
    const [destination, fee, credit] = await view('quoteDeposit', amount);
    if (!balances.ownerActive || destination !== wallet || fee !== (balances.walletActive ? 0n : 1_000_000n) ||
        fee + credit !== amount || credit === 0n) throw Error('Cannot verify deposit instructions.');
    result.activationEstimate = usdc(fee);
    result.creditEstimate = usdc(credit);
    result.action = depositAction({ network: net, owner, wallet, amountE6: amount, time: now() });
  } else if (mode === 'withdraw') {
    const available = v.source === 'spot' ? balances.spotE6 : balances.perpsE6;
    if (!balances.ownerActive || !balances.walletActive || !nextId || amount > available)
      throw Error('Check account activation and withdrawable balance.');
    result.destination = { owner, account: 'HyperCore perps' };
    result.amount = usdc(amount);
    result.source = v.source;
    result.transaction = await unsigned(wallet, w, 'withdrawUSDC', [v.source === 'spot', amount, nextId]);
  } else if (mode === 'ack') {
    if (v.ack !== result.pending?.id) throw Error('Pending withdrawal ID mismatch.');
    result.warning = 'Unlock only after confirming success or failure on both Core ledgers. Unlocking does not prove transfer outcome.';
    result.transaction = await unsigned(wallet, w, 'acknowledgeWithdrawal', [pending.id]);
  }
  checkFresh();
  return result;
}
