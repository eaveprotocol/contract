import { compileFiles } from '../../scripts/compile.mjs';
import { Interface } from 'ethers';
import { createHash } from 'node:crypto';

export function unifiedPins(artifacts) {
  const pins = {
    quote: compileFiles(['contracts/IEaveRead.sol', 'contracts/tools/UnifiedQuote.sol'], () => {}, { runs: 1 }).UnifiedQuote.bytecode,
    reader: { sha256: '931478a318b7610e08de50099f983329c7a4c49ce0a563c860b8bcbeab5866bd', ranges: [] },
  };
  for (const [name, methods] of [
    ['EavefiStrategyFactory', 'implementation reader spot margin ownerOf deploymentBlock'],
    ['EavefiStrategy', 'registry id plan takeProfit nextIntent pending cursor key execute reconcile isSpot'],
    ['UnifiedSpot', 'registry market cancelOrder orders fees pending pay acknowledge'],
    ['EavefiSpotMarket', 'owner'],
    ['UnifiedMargin', 'registry feeToken feePayer'],
  ]) {
    const a = artifacts[name],
      abi = new Interface(a.abi);
    pins[name] = {
      sha256: createHash('sha256')
        .update(Buffer.from(a.runtime.slice(2), 'hex'))
        .digest('hex'),
      ranges: Object.values(a.immutableReferences)
        .flat()
        .map(({ start, length }) => [start, length]),
      ...Object.fromEntries(methods.split(' ').map((m) => [m, abi.getFunction(m).selector])),
    };
    if (name === 'UnifiedSpot') pins.reserved = abi.getEvent('Reserved').topicHash;
    if (name === 'EavefiStrategyFactory') pins.changed = abi.getEvent('StrategyChanged').topicHash;
  }
  return pins;
}
