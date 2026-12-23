import fs from 'node:fs';
import solc from 'solc';
import { resolve, sep } from 'node:path';

const contractFiles = [
  'IEaveRead', 'HyperEVMRead',
  'IEavefiBoundary', 'EavefiOrderGate', 'KinetiqBoundary',
  'TriggerRoyalties', 'EavefiSequence', 'EavefiCoreWalletV1', 'EavefiCoreWalletFactory',
  'testnet/EavefiConditionFactory', 'testnet/EavefiCoreHedgeV1', 'testnet/EavefiPerpV1', 'testnet/EavefiSpotV1', 'testnet/EavefiSpotPairV1', 'testnet/EavefiSpotGtcV1', 'testnet/EavefiSpotSpendV1',
].map(name => `contracts/${name}.sol`);

export function compile(fixtures = false, { testnetProbe = false, conditionProbe = false, log = console.log } = {}) {
  const files = [...contractFiles];
  if (fixtures) files.push('tests/Boundary.sol', 'tests/ReadProbe.sol', 'tests/KinetiqFixture.sol');
  if (testnetProbe) files.push('tests/TestnetProbe.sol');
  if (conditionProbe) files.push('tests/ConditionReads.sol');
  return compileFiles(files, log);
}

export function compileHedge(fixtures = false) {
  const files = contractFiles.filter(f => !/KinetiqBoundary|EavefiConditionFactory|EavefiCoreWalletFactory/.test(f));
  if (!fixtures) return compileFiles(files, () => {});
  files.push('tests/CoreHedgeFixture.sol');
  // Anvil installs the locally compiled reader at the fixed testnet address.
  // Keep the public chain 998 reader fingerprint in the deployment source.
  const sources = Object.fromEntries(files.map(f => [f, { content: fs.readFileSync(f, 'utf8') }]));
  const hedge = sources['contracts/testnet/EavefiCoreHedgeV1.sol'];
  hedge.content = hedge.content.replace(
    '0x63b1937b5ac12cd38f00265fb1c09d4c5e14aff602523e254a99cd4f54b5c360',
    '0xf6d7ba91fe13f62e9780ad299710527312fd49f8f11ce8f4b912ab5506bbd37a',
  );
  return compileFiles(files, () => {}, { sources });
}

export function compileWallet({ fixtures = false, release } = {}) {
  const files = ['contracts/EavefiCoreWalletV1.sol', 'contracts/EavefiCoreWalletFactory.sol'];
  if (release !== undefined) {
    if (!/^EavefiCoreWalletFactoryV(?:[2-9]|[1-9]\d+)$/.test(release))
      throw Error('Check factory version name.');
    files.push('contracts/' + release + '.sol');
  }
  if (fixtures) files.push('tests/CoreWalletFixture.sol');
  return compileFiles(files, () => {}, { wallet: true });
}

export function compileFiles(files, log, { wallet = false, runs = 200, sources } = {}) {
  const input = {
    language: 'Solidity',
    sources: sources ?? Object.fromEntries(files.map((f) => [f, { content: fs.readFileSync(f, 'utf8') }])),
    settings: {
      viaIR: true,
      evmVersion: 'cancun',
      optimizer: { enabled: true, runs },
      outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object',
        'evm.deployedBytecode.immutableReferences', ...(wallet ? ['storageLayout'] : [])] } },
    },
  };
  // solc indexes immutableReferences by AST declaration id, not by field name or order.
  const walletFile = 'contracts/EavefiCoreWalletV1.sol';
  if (wallet) input.settings.outputSelection[walletFile] = { '': ['ast'] };
  const result = JSON.parse(
    solc.compile(JSON.stringify(input), {
      import: (name) => {
        // Later factory releases may extend the preceding implementation.
        if (wallet && /^contracts\/EavefiCoreWalletFactoryV[1-9]\d*\.sol$/.test(name) && fs.existsSync(name))
          return { contents: fs.readFileSync(name, 'utf8') };
        const path = resolve('node_modules', name);
        if (!['contracts', 'contracts-upgradeable'].some(pkg => path.startsWith(resolve('node_modules/@openzeppelin', pkg) + sep)))
          return { error: 'Unknown dependency' };
        return { contents: fs.readFileSync(path, 'utf8') };
      },
    }),
  );
  for (const err of result.errors ?? []) {
    if (err.severity === 'error') throw Error(err.formattedMessage);
    console.warn(err.formattedMessage);
  }
  const contracts = {};
  for (const file of files)
    for (const [name, item] of Object.entries(result.contracts[file])) {
      const live = item.evm.deployedBytecode.object,
        init = item.evm.bytecode.object;
      if (!init) continue;
      if (live.length > 49152 || init.length > 98304) throw Error(`EVM size limit ${name} ${live.length/2} ${init.length/2}`);
      contracts[name] = {
        abi: item.abi, bytecode: '0x' + init, runtime: '0x' + live,
        immutableReferences: item.evm.deployedBytecode.immutableReferences,
      };
      if (wallet) contracts[name].storageLayout = item.storageLayout;
      if (wallet && name === 'EavefiCoreWalletV1') {
        const definition = result.sources[walletFile].ast.nodes.find(n => n.nodeType === 'ContractDefinition' && n.name === name);
        contracts[name].immutableNames = Object.fromEntries(definition.nodes
          .filter(n => n.nodeType === 'VariableDeclaration' && n.mutability === 'immutable')
          .map(n => [n.id, n.name]));
      }
      log('Compiled', name, live.length / 2, 'runtime bytes');
    }
  return contracts;
}
if (import.meta.main) compile();
