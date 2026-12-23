import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { original } from './published-unified/sources.mjs';
import solc from 'solc';
import { ContractFactory, Interface, Wallet, ZeroAddress, toBeHex, zeroPadValue } from 'ethers';
import { testnetRpc as rpc } from '../scripts/v1-rpc.mjs';
import { factoryABI, strategyAddress, approval, action } from './published-unified/unified-client.mjs';
import replay from '../dist/unified/replay.json' with { type: 'json' };

const user = Wallet.createRandom(),
  actor = user.address;
const random = () => Wallet.createRandom().address;
const root = random(),
  spot = random(),
  margin = random(),
  market = random();
const reader = '0x958013415f2f9b53a7794D1be25693978287d26e';
const treasury = '0x74A7d6307E42751F7965212e4d6011b77EeF5258';
const file = 'tests/UnifiedProbe.sol';
const sources = { [file]: { content: readFileSync(file, 'utf8').replaceAll('PROBE_ADDRESS', actor) } };
const input = {
  language: 'Solidity',
  sources,
  settings: {
    viaIR: true,
    evmVersion: 'cancun',
    optimizer: { enabled: true, runs: 1 },
    outputSelection: { [file]: { '*': ['abi', 'evm.deployedBytecode.object'] } },
  },
};
const output = JSON.parse(
  solc.compile(JSON.stringify(input), {
    import: (name) => ({ contents: original((name.startsWith('@') ? 'node_modules/' : '') + name) }),
  }),
);
for (const issue of output.errors ?? []) if (issue.severity === 'error') throw Error(issue.formattedMessage);
const probes = output.contracts[file];
const mock = (name) => ({ code: '0x' + probes[name].evm.deployedBytecode.object, state: {} });
const abi = new Interface(probes.Probe.abi);
assert.equal(await rpc('eth_chainId', []), '0x3e6');
const { number: b, timestamp } = await rpc('eth_getBlockByNumber', ['latest', false]);
const active = { [toBeHex(0xe810, 20)]: { code: '0x600160005260206000f3' } };
async function deploy(name, args, from = random(), overrides = active) {
  const a = replay[name];
  const tx = await new ContractFactory(a.abi, a.bytecode).getDeployTransaction(...args);
  return rpc('eth_call', [{ from, ...tx }, b, overrides]);
}
const slot = (name, label) => toBeHex(replay[name].storage.find((s) => s.label === label).slot, 32);
const factory = 'EavefiStrategyFactory';
const setup = {
  [root]: {
    code: await deploy(factory, [998, reader, actor, treasury]),
    state: {
      [slot(factory, '_owner')]: zeroPadValue(actor, 32),
      [slot(factory, 'treasury')]: zeroPadValue(treasury, 32),
    },
  },
};
const result = await rpc('eth_call', [
  { to: root, data: factoryABI.encodeFunctionData('implementation') },
  b,
  setup,
]);
const [impl] = factoryABI.decodeFunctionResult('implementation', result);
const deps = { ...active, ...setup };
setup[impl] = { code: await deploy('EavefiStrategy', [], root), state: {} };
setup[spot] = {
  code: await deploy('UnifiedSpot', [root], random(), deps),
  state: { [slot('UnifiedSpot', 'market')]: zeroPadValue(market, 32) },
};
setup[margin] = { code: await deploy('UnifiedMargin', [root], random(), deps), state: {} };
setup[market] = {
  code: await deploy('EavefiSpotMarket', [root, treasury], spot),
  state: { [slot('EavefiSpotMarket', 'treasury')]: zeroPadValue(treasury, 32) },
};
setup[actor] = mock('Probe');
setup[reader] = mock('Ledger');
setup['0x3333333333333333333333333333333333333333'] = mock('Writer');
setup['0x2B3370eE501B4a559b57D449569354196457D8Ab'] = mock('Token');
for (const n of [0xe800, 0xe801, 0xe803, 0xe809, 0xe80e, 0xe810]) setup[toBeHex(n, 20)] = mock('Ledger');

const address = strategyAddress(root, impl, actor, 0);
const conditions = [
  { join: 0, asset: 0, field: 0, above: true, value: 50000e8 },
  { join: 1, asset: 2, field: 3, above: false, value: 10000000 },
];

for (let mode = 0; mode < 12; mode++) {
  const buy =
    mode === 10
      ? action('spotSell', { limit: 99e8, budget: 12006000 })
      : action('spotBuy', {
          limit: 100e8,
          budget: 1200600000,
          gainBps: mode === 7 ? 100 : 0,
          gtc: mode === 8,
          cancelBid: mode === 8 ? 105e8 : 0,
          cancelAbove: mode === 8,
        });
  const perp = action(mode === 4 ? 'long' : 'short', {
    size: 12e6,
    maxUsd: 20e8,
    limit: mode === 4 ? 101e8 : 99e8,
    leverage: 3,
    slippageBps: 50,
  });
  const stages =
    mode === 4
      ? [
          { conditions, actions: [buy] },
          { conditions, actions: [perp] },
        ]
      : [{ conditions, actions: [buy, perp] }];
  if (mode === 9) stages[0].conditions = [{ ...conditions[0], field: 2 }];
  if (mode === 11) stages[0].conditions = [{ ...conditions[0], join: 1 }];
  if (mode === 6)
    stages[0].conditions = [
      ...conditions,
      { join: 1, asset: 2, field: 4, above: true, value: 99e8 },
      { join: 1, asset: 2, field: 5, above: false, value: 10000000 },
    ];
  const plan = { trigger: ZeroAddress, expiry: Number(timestamp) + 3600, stages };
  async function sign(revision) {
    const { domain, types, message } = approval(998, root, actor, address, revision, plan);
    return user.signTypedData(domain, types, message);
  }
  const data = abi.encodeFunctionData('run', [root, spot, margin, plan, await sign(1), await sign(2), mode]);
  const [ok] = abi.decodeFunctionResult('run', await rpc('eth_call', [{ to: actor, data }, b, setup]));
  assert(ok);
  console.log(
    '998 state override',
    Number(b),
    [
      'spot to short',
      'amend',
      'partial stop',
      'cancel pending',
      'second IF to long',
      'cancel unused',
      'lazy provision + spot checks',
      'paired 1% exit',
      'GTC hold and cancel',
      'reject funding',
      'spot sell to short',
      'reject malformed IF',
    ][mode],
  );
}
