// No wallet, public RPC, funded account or real signed payload is used here.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import {test as nodeTest} from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { localChain } from '../scripts/local-chain.mjs';
import { localServer } from '../scripts/unified-sign.mjs';
import { reconnectOnDevnet, signOnDevnet } from '../scripts/sign/local-sign.mjs';
import { BlockSignFailure } from '../scripts/sign/block-mode.mjs';

// The deployment package pins the Windows x64 build of Anvil.
const test = process.platform === 'win32' && process.arch === 'x64' ? nodeTest : nodeTest.skip;

function post(url, input, origin, headers = {}) {
  assert.equal(new URL(url).hostname,'127.0.0.1');
  return fetch(url, {method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),
    headers:{'Content-Type':'application/json', ...(origin ? {origin} : {}), ...headers},
    body:JSON.stringify(input)});
}
const req = (method,params=[],id=1) => ({jsonrpc:'2.0',id,method,params});

nodeTest('only a 4100 from the settings signer qualifies for reconnection', async t => {
  const genesis = '0x' + 'a'.repeat(64);
  t.mock.method(globalThis,'fetch',async () =>
    Response.json({chainId:'0x539',genesis,rpc:'http://127.0.0.1:8545'}));
  for (const [stage,code] of [['read',4100],['sign',4001],['sign',4100]]) {
    let chain = '0x3e7', signs = 0;
    const error = Object.assign(Error(), {code});
    const ask = async (method,params) => {
      if (method === 'eth_chainId') return chain;
      if (method === 'wallet_switchEthereumChain') { chain = params[0].chainId; return; }
      assert.equal(method,'eth_getBlockByNumber');
      if (stage === 'read') throw error;
      return {number:'0x0',hash:genesis};
    };
    await assert.rejects(signOnDevnet({
      ask, check:expected => assert.equal(expected,chain), status:() => {}, stranded:() => assert.fail(),
      sign:async () => { signs++; throw {code:-32603,data:{originalError:error}}; },
    }), failure => {
      assert.equal(failure instanceof BlockSignFailure && failure.code === 4100,stage === 'sign' && code === 4100);
      assert.equal(failure.code,code);
      return true;
    });
    assert.equal(signs,stage === 'sign' ? 1 : 0);
    assert.equal(chain,'0x3e7');
  }
});

nodeTest('4100 recovery only re-requests account access on the verified local network, then returns to 999', async t => {
  const genesis = '0x' + 'a'.repeat(64);
  t.mock.method(globalThis,'fetch',async (url,options) => {
    assert.equal(url,'/local-chain');
    assert.equal(options.body,'{}');
    return Response.json({chainId:'0x539',genesis,rpc:'http://127.0.0.1:8545'});
  });
  for (const mode of ['success','cancel','wrong-account','wrong-network']) {
    let chain = '0x3e7', original = true, requests = 0;
    const ask = async (method,params) => {
      if (method === 'eth_chainId') return chain;
      if (method === 'wallet_switchEthereumChain') {
        assert.equal(params[0].chainId,chain === '0x3e7' ? '0x539' : '0x3e7');
        chain = params[0].chainId;
        return null;
      }
      if (method === 'eth_getBlockByNumber')
        return {number:'0x0',hash:mode === 'wrong-network' ? '0x0' : genesis};
      assert.equal(method,'wallet_requestPermissions');
      assert.equal(chain,'0x539');
      assert.deepEqual(params,[{eth_accounts:{}}]);
      requests++;
      if (mode === 'cancel') throw Object.assign(Error(),{code:4001});
      original = mode !== 'wrong-account';
      return [{parentCapability:'eth_accounts',caveats:[]}];
    };
    const check = (expected='0x3e7') => {
      assert.equal(chain,expected);
      if (!original) throw Error('changed account');
    };
    const op = reconnectOnDevnet({ask,check,status:() => {},stranded:() => assert.fail()});
    if (mode === 'success') await op;
    else await assert.rejects(op, /cancelled|changed account|differs from this PC/);
    assert.equal(requests, mode === 'wrong-network' ? 0 : 1);
    assert.equal(chain,'0x3e7');
  }
});

test('only an explicit same-origin empty request opens a genuine, restricted 1337 chain', async t => {
  const devnet = localChain({port:0});
  const server = localServer(() => assert.fail('Unexpected HyperEVM RPC'),new Uint8Array(),devnet);
  t.after(() => {server.close();devnet.close();});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const url = origin + '/local-chain';
  assert.equal((await post(url,{})).status,403);
  assert.equal((await post(url,{},'https://example.invalid')).status,403);
  assert.equal((await post(url,{port:8080},origin)).status,400);
  assert.equal((await post(url,[],origin)).status,400);
  const [a,b] = await Promise.all([post(url,{},origin),post(url,{},origin)]);
  assert.equal(a.status,200);
  const info = await a.json();
  assert.deepEqual(await b.json(),info);
  assert.equal(info.chainId,'0x539');
  assert.match(info.genesis,/^0x[0-9a-f]{64}$/);
  const endpoint = info.rpc;
  const ext = 'chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn';
  const batch = await post(endpoint,[
    req('eth_chainId'),req('eth_getBlockByNumber',['0x0',false],2),req('eth_accounts',[],3),
    req('net_version',[],4),req('web3_clientVersion',[],5),
  ],ext);
  assert.equal(batch.headers.get('access-control-allow-origin'),ext);
  const results = await batch.json();
  assert.equal(results[0].result,'0x539');
  assert.equal(results[1].result.hash,info.genesis);
  assert.equal(results[1].result.transactions.length,0);
  assert.deepEqual(results[2].result,[]);
  assert.equal(results[3].result,'1337');
  assert.match(results[4].result,/^anvil\//i);
  assert.equal((await post(endpoint,req('eth_chainId'),'https://example.invalid')).status,403);
  assert.equal((await post(endpoint,req('eth_chainId'),'null')).status,403);
  assert.equal((await post(endpoint,req('eth_chainId'),null,{'Content-Type':'text/plain'})).status,403);
  const blocked = ['eth_sendTransaction','eth_sendRawTransaction','eth_sign','eth_signTypedData_v4',
    'personal_sign','anvil_setBalance','anvil_reset','evm_mine','debug_traceTransaction'];
  const mixed = await (await post(endpoint,[
    req('eth_chainId'),...blocked.map((m,i)=>req(m,[],i+2))
  ])).json();
  assert.equal(mixed[0].result,'0x539');
  assert.equal(mixed.length,blocked.length+1);
  for (const reply of mixed.slice(1)) assert.equal(reply.error.code,-32601);
  assert.equal((await (await post(endpoint,req('eth_blockNumber'))).json()).result,'0x0');
  assert.deepEqual(await (await post(url,{},origin)).json(),info);
  const closed = once(server,'close');
  server.close();
  await closed;
  await assert.rejects(post(endpoint,req('eth_chainId')));
});

test('an occupied endpoint is not replaced or reused', async t => {
  const existing = createServer((_,res) => res.end('original')).listen(0,'127.0.0.1');
  await once(existing,'listening');
  const port = existing.address().port;
  const devnet = localChain({port});
  t.after(() => {existing.close();devnet.close();});
  await assert.rejects(devnet.open(),/busy/);
  assert.equal(await (await fetch('http://127.0.0.1:'+port)).text(),'original');
});

test('the devnet expires even if the wallet polls it', async t => {
  const devnet = localChain({port:0,lifetime:350});
  t.after(devnet.close);
  const info = await devnet.open();
  await delay(160);
  assert.equal((await (await post(info.rpc,req('eth_chainId'))).json()).result,'0x539');
  await delay(245);
  await assert.rejects(post(info.rpc,req('eth_chainId')));
});
