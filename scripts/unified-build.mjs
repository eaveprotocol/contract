import { unifiedPins } from './unified-pins.mjs';
import { compileFiles } from './compile.mjs';
import { marginSources } from './v1-margin.mjs';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { keccak256, sha256 } from 'ethers';

export function checkedReader(pins) {
  // The factory admits one exact deployed reader. Its compiler settings
  // differ from those used to fit the executor under EIP-170.
  const { HyperEVMRead: reader } = compileFiles(
    ['contracts/HyperEVMRead.sol', 'contracts/IEaveRead.sol'],
    () => {},
    { runs: 200 },
  );
  const source = readFileSync('contracts/unified/EavefiStrategyFactory.sol', 'utf8');
  const expected = /READER_HASH = (0x[0-9a-f]{64});/.exec(source)?.[1];
  if (
    keccak256(reader.runtime) !== expected ||
    sha256(reader.runtime) !== '0x' + pins.reader.sha256 ||
    Object.keys(reader.immutableReferences).length
  )
    throw Error('Reader bytecode does not match factory and SDK');
  return reader;
}

export const unifiedSources = [
  ...marginSources,
  'contracts/v1/EavefiSpotMarket.sol',
  ...['CoreMarkets', 'MarketSpot', 'MarketMarginWallet', 'StrategyTypes', 'Conditions', 'UnifiedSpot', 'UnifiedMargin', 'EavefiStrategyFactory'].map(
    (name) => 'contracts/unified/' + name + '.sol',
  ),
];

if (import.meta.main) {
  const output = compileFiles(unifiedSources, console.log, { runs: 1 });
  const pins = unifiedPins(output);
  output.HyperEVMRead = checkedReader(pins);
  mkdirSync('dist/unified', { recursive: true });
  writeFileSync('dist/unified/contracts.json', JSON.stringify(output));
  writeFileSync('dist/unified/pins.json', JSON.stringify(pins, null, 2) + '\n');
}
