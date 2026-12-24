import { mkdirSync, writeFileSync } from 'node:fs';
import { Interface, sha256 } from 'ethers';
import { compileFiles } from './compile.mjs';
import { checkedReader, unifiedSources } from './unified-build.mjs';

// The discovery keys match inspectDeployment. This is an independent release:
// never merge these pins into the published V1 profiles.
export const accountSources = [...unifiedSources,
  ...['AccountFactory','AccountFunds','AccountSpot','AccountMargin'].map(name => 'contracts/unified/' + name + '.sol')];

export function accountPins(artifacts) {
  const pins = {
    accountModel: 1,
    reader: { sha256: 'dd2a26879937c5edc15feafe5c97928c28857100469f344f0599c2a5fcadc951', ranges: [] },
  };
  for (const [key, name, methods] of [
    ['EavefiStrategyFactory','AccountFactory','implementation reader spot margin ownerOf deploymentBlock prices accountModel'],
    ['EavefiStrategy','StrategyAccount','registry id plan takeProfit nextIntent pending cursor key execute reconcile isSpot'],
    ['UnifiedSpot','AccountSpot','registry market cancelOrder orders fees reserved pay'],
    ['UnifiedMarket','AccountFunds','owner available inventory venueBalance pending nonce acknowledge'],
    ['UnifiedMargin','AccountMargin','registry feeToken feePayer close'],
  ]) {
    const a = artifacts[name], abi = new Interface(a.abi);
    pins[key] = {
      sha256: sha256(a.runtime).slice(2),
      ranges: Object.values(a.immutableReferences).flat().map(({start,length}) => [start,length]),
      ...Object.fromEntries(methods.split(' ').map(m => [m, abi.getFunction(m).selector])),
    };
    if (name === 'AccountSpot') pins.reserved = abi.getEvent('Reserved').topicHash;
    if (name === 'AccountFactory') pins.changed = abi.getEvent('StrategyChanged').topicHash;
  }
  return pins;
}

if (import.meta.main) {
  const output = compileFiles(accountSources, console.log, {runs: 1});
  const pins = accountPins(output);
  output.HyperEVMRead = checkedReader(pins);
  mkdirSync('dist/account', {recursive:true});
  writeFileSync('dist/account/contracts.json', JSON.stringify(output));
  writeFileSync('dist/account/pins.json', JSON.stringify(pins,null,2) + '\n');
}
