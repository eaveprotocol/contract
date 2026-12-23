// Route only the read precompile addresses to test doubles in 998 state overrides.
// Production artifacts and release checks never load this compiler input.
import solc from 'solc';
import { readFileSync, writeFileSync } from 'node:fs';
import { unifiedSources, original } from './published-unified/sources.mjs';

const selection = {};
for (const [file, names] of Object.entries({
  'contracts/unified/EavefiStrategyFactory.sol': ['EavefiStrategyFactory', 'EavefiStrategy'],
  'contracts/unified/UnifiedSpot.sol': ['UnifiedSpot'],
  'contracts/unified/UnifiedMargin.sol': ['UnifiedMargin'],
  'contracts/v1/EavefiSpotMarket.sol': ['EavefiSpotMarket'],
}))
  selection[file] = Object.fromEntries(
    names.map((name) => [name, ['abi', 'storageLayout', 'evm.bytecode.object']]),
  );
const sources = Object.fromEntries(
  unifiedSources.map((file) => [
    file,
    { content: original(file).replace(/address\(0x(80[0139e]|810)\)/gi, 'address(0xe$1)') },
  ]),
);
const output = JSON.parse(
  solc.compile(
    JSON.stringify({
      language: 'Solidity',
      sources,
      settings: {
        viaIR: true,
        evmVersion: 'cancun',
        optimizer: { enabled: true, runs: 1 },
        outputSelection: selection,
      },
    }),
    { import: (name) => ({ contents: readFileSync('node_modules/' + name, 'utf8') }) },
  ),
);
for (const issue of output.errors ?? []) if (issue.severity === 'error') throw Error(issue.formattedMessage);
const fixtures = {};
for (const file of Object.values(output.contracts))
  for (const [name, c] of Object.entries(file))
    fixtures[name] = { abi: c.abi, bytecode: '0x' + c.evm.bytecode.object, storage: c.storageLayout.storage };
writeFileSync('dist/unified/replay.json', JSON.stringify(fixtures));
