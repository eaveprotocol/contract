// Frozen test inputs for the original 998 receipts and their release ABI.
// They must never become inputs to the candidate build.
import { readFileSync } from 'node:fs';
import { marginSources } from '../../scripts/v1-margin.mjs';

export const unifiedSources = [
  ...marginSources,
  'contracts/v1/EavefiSpotMarket.sol',
  ...['StrategyTypes','Conditions','UnifiedSpot','UnifiedMargin','EavefiStrategyFactory']
    .map(name => 'contracts/unified/' + name + '.sol'),
];
export function original(file) {
  if (file === 'contracts/v1/EavefiSpotFactory.sol')
    return readFileSync('tests/published-v1/EavefiSpotFactory.sol','utf8');
  return readFileSync(file.replace(/^contracts\/unified\//,'tests/published-unified/'),'utf8');
}
