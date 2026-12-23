import published998 from '../releases/unified-998-pins.json' with {type:'json'};
import { Interface } from 'ethers';
import { createHash } from 'node:crypto';

export function unifiedPins(artifacts) {
  const pins = {
    published998,
    reader: { sha256: 'dd2a26879937c5edc15feafe5c97928c28857100469f344f0599c2a5fcadc951', ranges: [] },
  };
  for (const [name, methods] of [
    ['EavefiStrategyFactory', 'implementation reader spot margin ownerOf deploymentBlock prices'],
    ['EavefiStrategy', 'registry id plan takeProfit nextIntent pending cursor key execute reconcile isSpot'],
    ['UnifiedSpot', 'registry market cancelOrder orders fees pending pay acknowledge'],
    ['UnifiedMarket', 'owner'],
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
