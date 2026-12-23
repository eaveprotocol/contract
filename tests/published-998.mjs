// solc embeds source names and content hashes in bytecode. Only historical
// receipt/replay tests use the original compiler input. New builds never do.
import { original } from './published-unified/sources.mjs';
import { compileFiles } from '../scripts/compile.mjs';
import { sources as spotSources } from '../scripts/v1-candidate.mjs';
import { marginSources } from '../scripts/v1-margin.mjs';
import { candidatePins } from '../scripts/v1-pins.mjs';

export const publishedName = value => value.replaceAll(/Eavefi(?=[A-Z])/g, 'Eave');

export function publishedSources(files) {
  return Object.fromEntries(files.map(file => [
    publishedName(file), { content: publishedName(original(file)) },
  ]));
}

export function publishedContracts(files, runs = 1) {
  const sources = publishedSources(files);
  const compiled = compileFiles(Object.keys(sources), () => {}, { runs, sources });
  return Object.fromEntries(Object.entries(compiled).map(([key, artifact]) =>
    [key.replace(/^Eave/, 'Eavefi'), artifact]));
}

export function publishedV1() {
  const base = publishedContracts(spotSources);
  base.HyperEVMRead = publishedContracts(spotSources.slice(0, 2), 200).HyperEVMRead;
  const wallet = publishedContracts(['contracts/EavefiCoreWalletV1.sol', 'contracts/EavefiCoreWalletFactory.sol'], 200);
  const margin = publishedContracts(marginSources);
  const pins = JSON.stringify(candidatePins(base, margin), null, 2) + '\n';
  return { base, wallet, margin, pins };
}
