import { getAddress, getBytes, hexlify, ZeroAddress } from 'ethers';

export const implementationSlot = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';

// All immutable uses in this factory are OpenZeppelin UUPS __self.
export function verifyImplementation(code, artifact, address) {
  const refs = Object.values(artifact.immutableReferences ?? {});
  const expected = getBytes(artifact.runtime);
  if (refs.length !== 1 || !refs[0].length || expected.length * 2 + 2 !== code.length)
    throw Error('Factory implementation code mismatch.');
  for (const { start, length } of refs[0]) {
    if (length !== 32 || !Number.isSafeInteger(start) || start < 0 || start + 32 > expected.length)
      throw Error('Invalid implementation address offset.');
    const word = code.slice(2 + start * 2, 2 + (start + length) * 2);
    if (!/^0{24}[0-9a-fA-F]{40}$/.test(word)) throw Error('Invalid implementation address.');
    address ??= getAddress('0x' + word.slice(24));
    if (address === ZeroAddress || word.toLowerCase() !== address.slice(2).toLowerCase().padStart(64, '0'))
      throw Error('Implementation address mismatch.');
    expected.set(getBytes('0x' + word), start);
  }
  if (hexlify(expected) !== code.toLowerCase()) throw Error('Factory implementation code mismatch.');
}

export async function verifyProxy(chain, factory, artifact) {
  const word = await chain.storage(factory, implementationSlot);
  if (!/^0x0{24}[0-9a-fA-F]{40}$/.test(word)) throw Error('Check factory implementation slot.');
  const implementation = getAddress('0x' + word.slice(-40));
  verifyImplementation(await chain.code(implementation), artifact, implementation);
  return implementation;
}
