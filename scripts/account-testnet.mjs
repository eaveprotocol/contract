// Independent testnet-only profile. No signer, secret or arbitrary bytecode is accepted.
import assert from 'node:assert/strict';
import artifacts from '../dist/account/contracts.json' with { type: 'json' };
import pins from '../dist/account/pins.json' with { type: 'json' };
import { reviewTestnet, saveRelease } from './unified-testnet.mjs';
import { readOnly } from './sign/review.mjs';
import { deploymentServer } from './sign/server.mjs';

const templates = Object.freeze({
  "HyperEVMRead": "0x1bbcbdf809c70293b48aa51991314d4b4c479e5bbbd2ecd4835a7ca01557640c",
  "AccountFactory": "0x15fd3d5c21884a1c88af6435e4b10f12dfa6dac477c2abdda10b8cfa5255ed55",
  "AccountSpot": "0xf8a6e3f6d7ab74933954131eabe5af0c990a99ea40b32b9a47ee10f2e1f2c7d7",
  "AccountMargin": "0xacc39cc560df1d2cd43a1ebbaeb23fe0feee03955cf016a19b244f7e21e4231c"
});
const code = Object.fromEntries(Object.keys(templates).map(name => [name, artifacts[name].bytecode]));

export function reviewAccount(rpc, input) {
  assert.equal(pins.accountModel, 1);
  return reviewTestnet(rpc, input, code, { templates, pins, source: { accountModel: 1 } });
}

if (import.meta.main) {
  const rpc = readOnly(998);
  assert.equal(await rpc('eth_chainId'), '0x3e6');
  const review = async (rpc, input) => {
    const result = await reviewAccount(rpc, input);
    if (result.verified) saveRelease(result.verified);
    return result;
  };
  deploymentServer(998, rpc, review, undefined, undefined, true).listen(18796, '127.0.0.1', () =>
    console.log('Eave Strategy Account · HyperEVM testnet 998 · http://127.0.0.1:18796/'));
}
