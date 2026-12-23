// Rebuild every release from the Solidity sources and the pinned compiler.
import { hedgeRelease } from './hedge-release.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { compile, compileWallet } from './compile.mjs';

mkdirSync('dist/v1', { recursive: true });
const save = (name, data) => writeFileSync('dist/' + name + '.json', JSON.stringify(data, null, 2) + '\n');
save('v1/wallet', compileWallet());
save('v1/fixtures', compileWallet({ fixtures: true }));
await import('./v1-client.mjs');
const contracts = compile();
save('contracts', contracts);
save('v1/hedges', hedgeRelease(contracts));
// Public V1 spot UI. CREATE2 discovery needs the exact child init code.
save('v1/pair', {
  engine:contracts.EavefiSpotPairV1.abi,
  factory:contracts.EavefiSpotPairFactoryV1.abi,
  wallet:contracts.EavefiSpotPairWalletV1.abi,
  creation:contracts.EavefiSpotPairWalletV1.bytecode,
});
save('v1/gtc', {factory:contracts.EavefiSpotGtcV1.abi, wallet:contracts.EavefiGtcWalletV1.abi});
save('v1/spend', {factory:contracts.EavefiSpotSpendV1.abi, wallet:contracts.EavefiSpendWalletV1.abi});
