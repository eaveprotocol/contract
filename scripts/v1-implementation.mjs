// Only use a locally reviewed release artifact. ERC-1967 identifies an implementation,
// but neither its address nor its self-reported version authenticates its behavior.
import { readFileSync } from 'node:fs';
export { implementationSlot, verifyImplementation, verifyProxy } from './v1-integrity.mjs';

export function loadImplementation(path) {
  const a = JSON.parse(readFileSync(path, 'utf8'));
  if (![a?.bytecode, a?.runtime].every(s => typeof s === 'string' && /^0x(?:[0-9a-fA-F]{2})+$/.test(s)) ||
      a.bytecode.length > 98306 || a.runtime.length > 49154 || !Array.isArray(a.storageLayout?.storage))
    throw Error('Check compiled factory implementation artifact.');
  return a;
}

if (import.meta.main) {
  const { compileWallet } = await import('./compile.mjs');
  const [release, ...extra] = process.argv.slice(2);
  if (!release || extra.length) throw Error('npm run --silent v1:implementation -- EavefiCoreWalletFactoryV2');
  const artifact = compileWallet({ release })[release];
  if (!artifact) throw Error('Check implementation contract and filename.');
  console.log(JSON.stringify(artifact, null, 2));
}
