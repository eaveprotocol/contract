// Unsigned HyperEVM testnet requests. No key input, signing or transaction submission.
import { parseArgs } from 'node:util';
import { ContractFactory, Interface, ZeroAddress, getAddress, keccak256 } from 'ethers';
import { compileWallet } from './compile.mjs';
import { snapshot } from './v1-rpc.mjs';
import { loadImplementation, verifyImplementation, verifyProxy, implementationSlot } from './v1-implementation.mjs';

const help = `npm run --silent v1:factory -- --from ADDRESS --deploy ADMIN
npm run --silent v1:factory -- --from ADDRESS --deploy-implementation FILE
npm run --silent v1:factory -- --from ADDRESS --factory PROXY [--current FILE]
  [--upgrade IMPLEMENTATION --artifact FILE [--call-data HEX] | --transfer ADMIN | --cancel-transfer | --accept]`;

function address(value) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(value) || value === ZeroAddress) throw Error(help);
  return getAddress(value);
}

// Check the existing slots before signing. This is not a substitute for reviewing
// nested type changes, namespaced storage or the migration itself.
function checkLayout(previous, next) {
  for (const [i, old] of previous.storageLayout.storage.entries()) {
    const field = next.storageLayout.storage[i];
    if (!field || ['label', 'slot', 'offset', 'type'].some(k => old[k] !== field[k]))
      throw Error('Factory storage layout changed.');
  }
}

export async function prepareFactory(args, { artifacts, rpc, now } = {}) {
  const flag = { type: 'boolean' }, input = { type: 'string' };
  const actions = { deploy: input, 'deploy-implementation': input, upgrade: input,
    transfer: input, 'cancel-transfer': flag, accept: flag };
  const { values: v, tokens } = parseArgs({ args, tokens: true, options: {
    ...actions, help: flag, from: input, factory: input, current: input, artifact: input, 'call-data': input,
  } });
  if (v.help) return help;
  const modes = Object.keys(actions).filter(k => Object.hasOwn(v, k));
  const mode = modes[0] ?? 'status';
  const deploying = mode === 'deploy' || mode === 'deploy-implementation';
  if (new Set(tokens.map(t => t.name)).size !== tokens.length || modes.length > 1 ||
      deploying === Object.hasOwn(v, 'factory') || (deploying && v.current !== undefined) ||
      (mode === 'upgrade') !== Object.hasOwn(v, 'artifact') ||
      (v['call-data'] !== undefined && (mode !== 'upgrade' || !/^0x(?:[0-9a-fA-F]{2})*$/.test(v['call-data']))))
    throw Error(help);
  const from = address(v.from);
  const factory = deploying ? undefined : address(v.factory);
  const candidate = ['deploy', 'transfer', 'upgrade'].includes(mode) ? address(v[mode]) : undefined;
  const { EavefiCoreWalletFactory: F, EavefiCoreWalletFactoryProxy: P } = artifacts ?? compileWallet();
  const chain = await snapshot(from, { rpc, now });
  const { block, code, call, read, checkFresh } = chain;
  const result = { network: 'testnet', chainId: 998, block, broadcast: false, mode, factory, from };
  if (deploying) {
    let data;
    if (mode === 'deploy') {
      data = (await new ContractFactory(P.abi, P.bytecode).getDeployTransaction(candidate)).data;
      if (await call({ from, data }) !== P.runtime) throw Error('Factory creation simulation failed');
      result.initialOwner = candidate;
    } else {
      const next = loadImplementation(v[mode]);
      checkLayout(F, next);
      data = next.bytecode;
      verifyImplementation(await call({ from, data }), next);
      result.creationCodeHash = keccak256(data);
    }
    checkFresh();
    return { ...result, transaction: { from, data, chainId: 998 } };
  }

  if (await code(factory) !== P.runtime) throw Error('Factory proxy code mismatch.');
  const current = v.current === undefined ? F : loadImplementation(v.current);
  checkLayout(F, current);
  const implementation = await verifyProxy(chain, factory, current);
  const iface = new Interface(F.abi);
  const view = (method, to = factory) => read(to, iface, method);
  const [[owner], [pendingOwner], [version], [family]] = await Promise.all([
    view('owner'), view('pendingOwner'), view('factoryVersion'), view('FACTORY_ID'),
  ]);
  Object.assign(result, { implementation, owner, pendingOwner: pendingOwner === ZeroAddress ? null : pendingOwner,
    factoryVersion: String(version) });
  if (mode === 'status') {
    checkFresh();
    return result;
  }
  if (from !== (mode === 'accept' ? pendingOwner : owner)) throw Error('Check factory admin rights.');
  if (mode === 'upgrade') {
    const next = loadImplementation(v.artifact);
    checkLayout(current, next);
    const runtime = await code(candidate);
    verifyImplementation(runtime, next, candidate);
    const [[id], [nextVersion], [uuid]] = await Promise.all([
      view('FACTORY_ID', candidate), view('factoryVersion', candidate), view('proxiableUUID', candidate),
    ]);
    if (id !== family || uuid !== implementationSlot || nextVersion <= version) throw Error('Compatible newer version required.');
    Object.assign(result, { nextVersion: String(nextVersion), nextCodeHash: keccak256(runtime), callData: v['call-data'] ?? '0x' });
  }
  const [method, params] = {
    upgrade: ['upgradeToAndCall', [candidate, result.callData]],
    transfer: ['transferOwnership', [candidate]],
    'cancel-transfer': ['transferOwnership', [ZeroAddress]],
    accept: ['acceptOwnership', []],
  }[mode];
  const tx = { from, to: factory, data: iface.encodeFunctionData(method, params) };
  if (await call(tx) !== '0x') throw Error('Factory simulation mismatch.');
  checkFresh();
  return { ...result, candidate, transaction: { ...tx, chainId: 998 } };
}

if (import.meta.main) {
  try {
    const result = await prepareFactory(process.argv.slice(2));
    console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2));
  } catch (err) {
    console.error(err.code?.startsWith('ERR_PARSE_ARGS') || err instanceof SyntaxError ? help : err.message);
    process.exitCode = 1;
  }
}
