// Offline only. Prepare unsigned CREATE requests from public configuration.
// No provider, private key, signing or broadcast support.
import { readFileSync, mkdirSync, writeFileSync, rmSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ContractFactory, Interface, getAddress, getCreateAddress, keccak256, sha256 } from 'ethers';
import { strict as assert } from 'node:assert';
import test from '../releases/unified-998.json' with { type: 'json' };
import { unifiedPins } from './unified-pins.mjs';

export const feeToken = '0xb88339CB7199b77E23DB6E890353E22632Ba630f';
export const contracts = ['HyperEVMRead', 'EavefiStrategyFactory', 'UnifiedSpot', 'UnifiedMargin'];
const roles = ['deployer', 'admin', 'treasury'];
const deny = new Set(
  [
    feeToken,
    '0x3333333333333333333333333333333333333333',
    '0x958013415f2f9b53a7794D1be25693978287d26e',
    ...Object.values(test),
  ]
    .filter((x) => typeof x === 'string' && /^0x[0-9a-f]{40}$/i.test(x))
    .map((x) => x.toLowerCase()),
);
export function validate(input) {
  // Direct CREATEs only. Missing treasury defaults to the transaction sender.
  // Explicit invalid addresses must still fail validation.
  const config = Object.hasOwn(input, 'treasury') ? input : { ...input, treasury: input.deployer };
  assert.deepEqual(Object.keys(config).sort(), ['chainId', 'nonce', ...roles].sort(), 'Public inputs only');
  assert.equal(config.chainId, 999);
  assert(
    Number.isSafeInteger(config.nonce) && config.nonce >= 0 && config.nonce <= Number.MAX_SAFE_INTEGER - 4,
  );
  for (const role of roles) {
    const value = getAddress(config[role]);
    assert(
      value === config[role] && BigInt(value) > 0xffffn && !deny.has(value.toLowerCase()),
      'Unsafe or testnet ' + role,
    );
  }
  assert(config.admin !== config.treasury || config.treasury === config.deployer,
    'A separate treasury cannot be the administrator');
  return config;
}
export function inventory(a, pins) {
  const reader = a.HyperEVMRead;
  assert.equal(
    keccak256(reader.runtime),
    '0xf6d7ba91fe13f62e9780ad299710527312fd49f8f11ce8f4b912ab5506bbd37a',
  );
  assert.equal(sha256(reader.runtime), '0x' + pins.reader.sha256);
  return Object.fromEntries(
    [...contracts, 'EavefiStrategy', 'UnifiedMarket', 'MarketSpotAccount', 'MarketMarginWallet'].map(
      (name) => {
        const { bytecode, runtime, abi } = a[name];
        const initBytes = (bytecode.length - 2) / 2 + new Interface(abi).deploy.inputs.length * 32;
        const runtimeBytes = (runtime.length - 2) / 2;
        assert(initBytes > 0 && initBytes <= 49152 && runtimeBytes > 0 && runtimeBytes <= 24576, name);
        return [
          name,
          { initBytes, runtimeBytes, creationHash: keccak256(bytecode), templateHash: keccak256(runtime) },
        ];
      },
    ),
  );
}
export async function prepare(input, a) {
  const config = validate(input);
  const { deployer, admin, treasury, nonce } = config;
  const [reader, factory, spot, margin] = contracts.map((_, i) =>
    getCreateAddress({ from: deployer, nonce: nonce + i }),
  );
  const impl = getCreateAddress({ from: factory, nonce: 1 });
  const market = getCreateAddress({ from: spot, nonce: 1 });
  const binding = { reader, factory, spot, margin, impl, market };
  for (const target of Object.values(binding))
    assert(!roles.some((k) => config[k] === target) && !deny.has(target.toLowerCase()));
  const args = [[], [999, reader, admin, treasury], [factory], [factory]];
  const deployments = await Promise.all(
    contracts.map(async (name, i) => {
      const { abi, bytecode } = a[name];
      const { data } = await new ContractFactory(abi, bytecode).getDeployTransaction(...args[i]);
      assert((data.length - 2) / 2 <= 49152);
      return {
        name,
        address: getCreateAddress({ from: deployer, nonce: nonce + i }),
        initHash: keccak256(data),
        request: { chainId: 999, from: deployer, nonce: nonce + i, value: '0x0', data },
      };
    }),
  );
  const connect = new Interface(a.EavefiStrategyFactory.abi).encodeFunctionData('connect', [spot, margin]);
  return {
    config,
    binding,
    deployments,
    adminCall: { chainId: 999, from: admin, to: factory, value: '0x0', data: connect },
  };
}
if (import.meta.main) {
  const { default: solc } = await import('solc');
  const [file, ...extra] = process.argv.slice(2);
  assert(!extra.length, 'Expected a single public config file');
  const dir = 'dist/unified-999';
  const staging = dir + '.tmp';
  // Invalidate stale plans before parsing a replacement configuration.
  rmSync(dir, { recursive: true, force: true });
  rmSync(staging, { recursive: true, force: true });
  const a = JSON.parse(readFileSync('dist/unified/contracts.json'));
  const pins = JSON.parse(readFileSync('dist/unified/pins.json'));
  assert.deepEqual(pins, unifiedPins(a), 'Unexpected local release');
  const manifest = {
    chainId: 999,
    status: file ? 'unsigned' : 'unconfigured',
    compiler: solc.version(),
    feeToken,
    artifacts: inventory(a, pins),
    order: [...contracts, 'connect'],
  };
  const plan = file ? await prepare(JSON.parse(readFileSync(file)), a) : null;
  function save(name, data) {
    const path = join(staging, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(data, null, 2) + '\n');
  }
  save('manifest.json', manifest);
  for (const name of Object.keys(manifest.artifacts)) save('artifacts/' + name + '.json', a[name]);
  if (plan) {
    const { adminCall, ...unsigned } = plan;
    save('unsigned.json', unsigned);
  }
  renameSync(staging, dir);
  console.log(dir, manifest.status, 'chain 999 · no broadcast');
}
