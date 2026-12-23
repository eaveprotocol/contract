// Offline policy/deployment preparation, plus read-only testnet probes and treasury preflight.
// No keys, wallet requests or transaction broadcast.
import { readFileSync } from 'node:fs';
import { ContractFactory, ZeroAddress, Interface, verifyTypedData } from 'ethers';
import { perpWire } from '../lib/policy.mjs';
import { snapshot, testnetRpc } from './v1-rpc.mjs';
import { spotWire, spotNotice, spotConfirmation, spotReturn } from './v1-spot.mjs';
import { pairWire, pairNotice } from './v1-spot-pair.mjs';
import { compileHedge } from './compile.mjs';
import { address, notice, hedgePlan, pairPlan, perpPlan, spotPlan } from './v1-plans.mjs';
export { hedgePlan, pairPlan, perpPlan, spotPlan };

function strategyId(value) {
  if (!/^0x[0-9a-f]{64}$/i.test(value) || BigInt(value) === 0n) throw Error('Check strategy ID.');
  return value.toLowerCase();
}

const treasuryInterface = new Interface([
  ...['owner', 'treasury', 'pendingTreasury', 'sequence', 'boundary'].map(name =>
    'function ' + name + '() view returns (address)'),
  'function proposeTreasury(address candidate)', 'function cancelTreasuryProposal()', 'function acceptTreasury()',
]);

async function prepareTreasury([mode, target, sender, next], rpc) {
  const factory = address(target);
  const from = sender ? address(sender) : ZeroAddress;
  const chain = await snapshot(from, { rpc });
  const read = async (to, name) => (await chain.read(to, treasuryInterface, name))[0];
  const [engine, owner, treasury, pendingTreasury] = await Promise.all(
    ['sequence', 'owner', 'treasury', 'pendingTreasury'].map(name => read(factory, name)));
  const [boundary, active] = await Promise.all([read(engine, 'boundary'), read(engine, 'treasury')]);
  if (boundary !== factory || active !== treasury || owner === ZeroAddress || treasury === ZeroAddress)
    throw Error('Check hedge factory, engine connection and recipient.');
  const result = { chainId: 998, broadcast: false, block: chain.block, factory, engine, owner, treasury, pendingTreasury };
  if (mode !== '--treasury') {
    const accept = mode === '--accept-treasury';
    if (from === ZeroAddress || from !== (accept ? pendingTreasury : owner))
      throw Error('Unauthorized recipient change.');
    const method = accept ? 'acceptTreasury' : next !== undefined ? 'proposeTreasury' : 'cancelTreasuryProposal';
    const params = next !== undefined ? [address(next)] : [];
    result.transaction = { from, to: factory, data: treasuryInterface.encodeFunctionData(method, params) };
    if (await chain.call(result.transaction) !== '0x') throw Error('Recipient update simulation failed.');
    if (params.length) result.candidate = params[0];
  }
  chain.checkFresh();
  return result;
}

export async function prepareHedge(args, { artifacts, rpc = testnetRpc } = {}) {
  const [mode, value] = args;
  if ((mode === '--treasury' && args.length === 2) || (mode === '--propose-treasury' && args.length === 4) ||
      (['--accept-treasury', '--cancel-treasury'].includes(mode) && args.length === 3))
    return prepareTreasury(args, rpc);
  if (mode === '--cancel' && args.length === 4) {
    const id = strategyId(args[3]);
    const iface = new Interface(['function cancel(bytes32 id)']);
    return { chainId: 998, broadcast: false, id, transaction: {
      from: address(args[2]), to: address(value), data: iface.encodeFunctionData('cancel', [id]),
    } };
  }
  const pair = mode?.startsWith('--pair-');
  const spot = mode?.startsWith('--spot-');
  if (mode === '--pair-settle' && args.length === 4) {
    const data = new Interface(['function settleFromCore(bytes32)']).encodeFunctionData('settleFromCore',[strategyId(args[3])]);
    return { chainId:998, broadcast:false, transaction:{from:address(args[2]),to:address(value),data} };
  }
  const operation = (spot || pair) ? mode.slice(7) : '';
  if ((operation === 'confirm' && args.length === 7) ||
      (operation === 'withdraw' && args.length === 6) || (operation === 'ack' && args.length === 4)) {
    const from = address(args[2]), to = address(value);
    const {data, ...details} = operation === 'confirm'
      ? spotConfirmation(strategyId(args[3]), args[4], args[5], JSON.parse(readFileSync(args[6], 'utf8')))
      : {data: operation === 'ack' ? spotReturn(undefined, undefined, args[3]) : spotReturn(...args.slice(3))};
    return { chainId:998, broadcast:false, notice:pair ? pairNotice : spotNotice, ...details, transaction:{from,to,data} };
  }
  const [engineName, makePlan, toWire] = pair ? ['EavefiSpotPairV1',pairPlan,pairWire]
    : spot ? ['EavefiSpotV1',spotPlan,spotWire]
    : mode?.startsWith('--perp-') ? ['EavefiPerpV1',perpPlan,perpWire]
    : ['EavefiCoreHedgeV1',hedgePlan,message => message];
  const update = ['--update', '--perp-update', '--spot-update','--pair-update'].includes(mode);
  if ((['--plan','--perp-plan','--spot-plan','--pair-plan'].includes(mode) && [2, 3].includes(args.length)) || (update && [3, 4].includes(args.length))) {
    const previousId = update ? strategyId(value) : undefined;
    const [path, signature] = args.slice(update ? 2 : 1);
    const result = makePlan(JSON.parse(readFileSync(path, 'utf8')));
    if (update) {
      if (result.id === previousId) throw Error('Sign amendments with a fresh nonce.');
      result.previousId = previousId;
    }
    if (!signature) return result;
    const { domain, message, types } = result;
    if (verifyTypedData(domain, types, message, signature) !== message.owner)
      throw Error('Strategy signer differs from owner.');
    const wire = toWire(message);
    const iface = new Interface((artifacts ?? compileHedge())[engineName].abi);
    return { ...result, transaction: { from: message.owner, to: domain.verifyingContract,
      data: update ? iface.encodeFunctionData('updateStrategy', [previousId, wire, signature])
        : iface.encodeFunctionData('register', [wire, signature]) } };
  }
  if (mode === '--artifacts' && args.length === 1) return artifacts ?? compileHedge();
  const probe = ['--probe','--perp-probe','--spot-probe','--pair-probe'].includes(mode) && args.length === 1;
  if (!probe && !(['--deploy','--perp-deploy','--spot-deploy','--pair-deploy'].includes(mode) && args.length === 2))
    throw Error('v1:hedge -- --artifacts | --pair-settle FACTORY CALLER INTENT | --pair-plan INPUT.json [SIGNATURE] | --pair-update OLD_ID INPUT.json [SIGNATURE] | --pair-probe | --pair-deploy TREASURY | --spot-confirm FACTORY OWNER INTENT SIDE SIZE FILLS.json | --spot-withdraw WALLET OWNER TOKEN AMOUNT ID | --spot-ack WALLET OWNER ID | --spot-probe | --spot-deploy TREASURY | --spot-plan INPUT.json [SIGNATURE] | --spot-update OLD_ID INPUT.json [SIGNATURE] | --perp-probe | --perp-deploy TREASURY | --perp-plan INPUT.json [SIGNATURE] | --perp-update OLD_ID INPUT.json [SIGNATURE] | --probe | --deploy TREASURY | --plan INPUT.json [SIGNATURE] | --update OLD_ID INPUT.json [SIGNATURE] | --cancel ENGINE OWNER ID | --treasury FACTORY | --propose-treasury FACTORY OWNER NEXT | --accept-treasury FACTORY NEXT | --cancel-treasury FACTORY OWNER');
  const treasury = probe ? '0x2222222222222222222222222222222222222222' : address(value);
  if (treasury === '0x2B3370eE501B4a559b57D449569354196457D8Ab')
    throw Error('Test USDC contract cannot receive fees.');
  const engine = (artifacts ?? compileHedge())[engineName];
  const transaction = await new ContractFactory(engine.abi, engine.bytecode).getDeployTransaction(treasury);
  // EIP-3860 applies to the actual creation input, including constructor arguments.
  const initBytes = (transaction.data.length - 2) / 2;
  if (initBytes > 49_152) throw Error('V1 deployment exceeds 49,152 bytes including constructor arguments.');
  const meta = { chainId: 998, notice: pair ? pairNotice : spot ? spotNotice : notice, broadcast: false, initBytes, remainingInitBytes: 49_152 - initBytes };
  if (!probe) return { ...meta, treasury, factoryOwnerRule: 'The direct engine deployer becomes the initial factory owner.', transaction };
  // eth_call defaults to the zero sender, which cannot own an Ownable factory.
  transaction.from = '0x1111111111111111111111111111111111111111';
  if (await rpc('eth_chainId', []) !== '0x3e6') throw Error('Testnet 998 only.');
  const height = await rpc('eth_blockNumber', []);
  const code = await rpc('eth_call', [transaction, height]);
  if (code === '0x' || code.length !== engine.runtime.length || code.length > 2 + 24_576 * 2) throw Error('Unexpected runtime length.');
  const gas = Number(await rpc('eth_estimateGas', [transaction]));
  if (!Number.isSafeInteger(gas) || gas <= 0) throw Error('Check deployment gas.');
  return { ...meta, block: Number(height), runtimeBytes: code.length / 2 - 1, gas, requiresBigBlocks: gas > 3_000_000 };
}

if (import.meta.main) {
  try {
    const result = await prepareHedge(process.argv.slice(2));
    console.log(JSON.stringify(result, (_, v) => typeof v === 'bigint' ? v.toString() : v, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
