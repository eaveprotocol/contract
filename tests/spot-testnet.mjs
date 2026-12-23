// Read-only verification of two live fills. No keys or transaction broadcasts.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Interface, ZeroHash, parseUnits, verifyTypedData } from 'ethers';
import { testnetRpc } from '../scripts/v1-rpc.mjs';
import { spotPlan, perpPlan, prepareHedge } from '../scripts/v1-hedge.mjs';
import { spotWire, spotConfirmation, spotReturn } from '../scripts/v1-spot.mjs';

const artifacts = JSON.parse(readFileSync('dist/contracts.json'));
const engine = '0x1631CE5c38b81D5c465Fd66890B338d6487BAc73';
const factory = '0xb486a4D0A9616A7E8F2fbf4E5917CDB59b545862';
const owner = '0x8AA81CCa514caAF9aC9167683d0218A11439fd52';
const api = new Interface(artifacts.EavefiSpotV1.abi);
const walletApi = new Interface(artifacts.EavefiSpotWalletV1.abi);
const samples = [
  ['buy', '0x2596310f6a1C14B654BFbd7430716b61B75F01c4',
    '0xfe34992ecb3457a51c27af17d0dd4f2d12123c4b0400405facd18316dd86ee67',
    '0x38efcf8f12ee762100d8a0cba67d03d4573a13e99da0a9950942e31a5eb4db5f',
    '0xc823eb17b3d1dc97ea003a0fdb716818c15644ac06abb34ee92bcebae74e4ad5',
    '0x5c89f77ffcfa567e5e030430e22c730000c50f6597fd75500052a2d2bbfe3069',
    { HYPE: '0.119916', USDC: '1.9212' }],
  ['sell', '0x61E73d096143F6F734dBFC5AC0De1A0D804B141f',
    '0xb6435899c48c0545f829a9ade278e0ad2d0c216c649ab72f52a3fc7b96feca9d',
    '0xd9fb9cc71ccdf310b0ff70b209de2adbafdd098884e38888abb36cd2b0de0c45',
    '0xee1058cc3bc59ce93c82d65b6b9c86ed3470aa711b060ccff598fae3906cfb1a',
    '0x3efe029cb5ec2dee40770430e22fae0000391a8250ef4cc0e2c6adef74e007d8',
    { USDC: '11.79279975' }],
];

async function rpc(method, params) {
  for (const delay of [15000, 30000, 60000, 0]) {
    try {
      return await testnetRpc(method, params);
    } catch (err) {
      if (err.code !== 'RPC_LIMIT' || !delay) throw err;
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}

async function read(fn, args, to = engine, iface = api) {
  const data = iface.encodeFunctionData(fn, args);
  const result = await rpc('eth_call', [{to, data}, 'latest']);
  return iface.decodeFunctionResult(fn, result);
}

async function info(type, user) {
  const response = await fetch('https://api.hyperliquid-testnet.xyz/info', {
    method: 'POST', headers: {'Content-Type':'application/json'}, signal: AbortSignal.timeout(15000),
    body: JSON.stringify({type, user, ...(type === 'userFills' ? {} : { startTime: 1797705800000 })}),
  });
  assert(response.ok);
  return response.json();
}

assert.equal(await rpc('eth_chainId', []), '0x3e6');
assert.equal((await read('boundary', []))[0], factory);
const deploy = await rpc('eth_getTransactionByHash', ['0x659ade30ed8665631e731faa5eceeefcf4142b8db42481fdb616fd5bb6510386']);
assert.equal(deploy.input.slice(0, -64), artifacts.EavefiSpotV1.bytecode);
const probe = await prepareHedge(['--spot-deploy', owner], {artifacts});
assert(probe.initBytes <= 49152 && probe.transaction.data.startsWith(artifacts.EavefiSpotV1.bytecode));

for (const [side, wallet, registration, execution, confirmation, hash, returns] of samples) {
  const tx = await rpc('eth_getTransactionByHash', [registration]);
  assert.equal(tx.to.toLowerCase(), engine.toLowerCase());
  const [raw, signature] = api.decodeFunctionData('register', tx.input);
  const at = Number(raw.expiry) - 1800;
  const spec = {engine, owner, initialTrigger:owner, hedges:[wallet], at, nonce:String(raw.nonce),
    plan:{version:2, network:'testnet', expiry:at+1800, blocks:[
      {kind:'if',asset:'HYPE',field:'mark',op:'ge',value:'1'},
      {kind:'and',asset:'HYPE',field:'bid',op:'ge',value:'1'},
      {kind:'then',asset:'HYPE',side,limits:{size:'0.12',limitPrice:side==='buy'?'135':'89.5',maxUsd:'18',slippage:'0.3'}},
    ]}};
  const {message, types, domain, id, totalFeeLimitE6} = spotPlan(spec, at);
  assert.equal(totalFeeLimitE6, 9000n);
  assert.equal(verifyTypedData(domain, types, message, signature), owner);
  const wire = spotWire(message);
  assert.equal(api.encodeFunctionData('register',[wire, signature]), tx.input);
  assert.equal((await read('digest', [wire]))[0], id);
  assert.throws(() => perpPlan(spec, at));
  for (const patch of [{side:'long'}, {side:'short'}, {leverage:2}, {asset:'BTC'},
    {limits:{...spec.plan.blocks[2].limits, budgetUsd:'18'}}]) {
    const invalid = structuredClone(spec);
    Object.assign(invalid.plan.blocks[2],patch);
    assert.throws(() => spotPlan(invalid,at));
  }
  const [intent] = await read('orderIntent', [id,0,0]);
  const sent = await rpc('eth_getTransactionByHash', [execution]);
  assert.equal(sent.to.toLowerCase(), engine.toLowerCase());
  assert.equal(sent.input, api.encodeFunctionData('execute',[wire,intent]));
  const fill = (await info('userFills', wallet)).find(f => f.hash === hash);
  assert.equal(fill.coin, '@1035');
  assert.equal(fill.side, side === 'buy' ? 'B' : 'A');
  assert.equal(fill.cloid, '0x' + intent.slice(-32));
  const size = parseUnits(fill.sz, 8);
  const usd = size * parseUnits(fill.px, 8) / 100000000n;
  const r = await read('receipts', [intent]);
  assert.equal(r.strategy,id);
  assert.equal(r.actual, 12000000n);
  assert.equal(r.actual, size);
  assert.equal(r.notionalUsd, usd);
  assert(r.settled);
  const confirm = await rpc('eth_getTransactionByHash', [confirmation]);
  assert.equal(spotConfirmation(intent,side,'0.12',[fill]).data, confirm.input);
  assert.throws(() => spotConfirmation(intent,side,'0.12',[fill, fill]));
  assert.throws(() => spotConfirmation(intent,side,'0.13',[fill]));
  assert.throws(() => spotConfirmation(intent,side,'0.12',[{...fill,coin:'HYPE'}]));
  const receipt = await rpc('eth_getTransactionReceipt', [confirmation]);
  assert.equal(receipt.status,'0x1');
  assert.equal(receipt.to.toLowerCase(),factory.toLowerCase());
  const split = receipt.logs.filter(log => log.address.toLowerCase() === engine.toLowerCase())
    .map(log => api.parseLog(log)).find(log => log?.name === 'RevenueSplit').args;
  assert.equal(split.intent,intent);
  assert.equal(split.protocol,usd*350n/100000000n);
  assert.equal(split.reward,usd*150n/100000000n);
  assert.equal((await read('pending', [id]))[0], ZeroHash);
  assert.equal((await read('reserved', [wallet]))[0], ZeroHash);
  assert.equal((await read('reservedRoyalty',[intent]))[0], 0n);
  assert.equal((await read('owner',[],wallet,walletApi))[0],owner);
  assert.equal((await read('withdrawalBlock',[],wallet,walletApi))[0],0n);
  const ledger = await info('userNonFundingLedgerUpdates',wallet);
  let next = 1;
  for (const [token, amount] of Object.entries(returns)) {
    const data = spotReturn(token,amount,String(next));
    assert.equal(walletApi.encodeFunctionData('withdrawSpot',[token === 'HYPE' ? 1105 : 0, parseUnits(amount,8),next]),data);
    next++;
    assert(ledger.some(({delta:d}) => d.type === 'spotTransfer' && d.user === wallet.toLowerCase()
      && d.destination === owner.toLowerCase() && d.token === token && parseUnits(d.amount,8) === parseUnits(amount,8)));
  }
  console.log({side, intent, hash, price:fill.px, size:fill.sz, returns});
}
