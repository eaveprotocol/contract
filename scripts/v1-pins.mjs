import {createHash} from 'node:crypto';
import {Interface} from 'ethers';

const pin=contract=>({
  sha256:createHash('sha256').update(Buffer.from(contract.runtime.slice(2),'hex')).digest('hex'),
  ranges:Object.values(contract.immutableReferences).flat().map(({start,length})=>[start,length])
});
export function candidatePins(spot,margin) {
  return {
    spot:pin(spot.EavefiSpotFactory),margin:pin(margin.EavefiHedgeFactoryV1),
    hedge:pin(margin.EavefiCoreHedgeV1),perp:pin(margin.EavefiPerpV1),reader:pin(spot.HyperEVMRead),
    reconcile:new Interface(margin.EavefiPerpV1.abi).getFunction('reconcile').selector
  };
}
