import { readFileSync } from 'node:fs';
import { keccak256 } from 'ethers';

// Match immutable V1 deployments regardless of owner address. Clients also
// check constructor bindings and derive every child address from creation code.
export function fingerprint(artifacts, engine = 'EavefiCoreHedgeV1') {
  const runtime = name => {
    const contract = artifacts[name];
    return {
      hash: keccak256(contract.runtime),
      ranges: Object.values(contract.immutableReferences).flat().map(({start,length}) => [start,length]),
    };
  };
  return {
    factory: runtime('EavefiHedgeFactoryV1'),
    engine: runtime(engine),
    wallet: runtime('EavefiHedgeWalletV1'),
    creation: artifacts.EavefiHedgeWalletV1.bytecode,
  };
}

export function hedgeRelease(artifacts) {
  const legacy = JSON.parse(readFileSync(new URL('../releases/hedge-81af973.json', import.meta.url)));
  const initial = JSON.parse(readFileSync(new URL('../releases/hedge-96b8486.json', import.meta.url)));
  const beforeIndex = JSON.parse(readFileSync(new URL('../releases/hedge-7cc1b3d.json', import.meta.url)));
  const beforeCap = JSON.parse(readFileSync(new URL('../releases/hedge-979fc30.json', import.meta.url)));
  const beforeSides = JSON.parse(readFileSync(new URL('../releases/hedge-6395b1c.json', import.meta.url)));
  return { initial, legacy, beforeIndex, beforeCap, beforeSides, exits: fingerprint(artifacts),
    perp: fingerprint(artifacts, 'EavefiPerpV1') };
}
