// Offline integration. Only the ephemeral loopback Anvil instance is used.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Contract, ContractFactory, JsonRpcProvider, ZeroAddress, AbiCoder, toBeHex } from 'ethers';
import { compileFiles } from '../scripts/compile.mjs';
import { action, approval, inspectDeployment, factoryABI, strategyABI } from '../scripts/unified-client.mjs';
import artifacts from '../dist/account/contracts.json' with {type:'json'};
import pins from '../dist/account/pins.json' with {type:'json'};

test('one strategy is the sender for Spot, Perps, fees and withdrawals', async t => {
  const {UnifiedMarketsFixture: fixture} = compileFiles(['tests/UnifiedMarketsFixture.sol'],()=>{});
  let anvil, rpc;
  t.after(() => {rpc?.destroy();anvil?.kill();});
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  const arch = process.arch === 'x64' ? 'amd64' : process.arch;
  const bin = 'node_modules/@foundry-rs/anvil-' + process.platform + '-' + arch +
    '/bin/anvil' + (process.platform === 'win32' ? '.exe' : '');
  anvil = spawn(bin, [
    '--host', '127.0.0.1', '--port', String(port), '--chain-id', '998', '--hardfork', 'cancun',
    '--mnemonic-random', '12', '--silent',
  ], { windowsHide:true, stdio: ['ignore', 'ignore', 'inherit'] });
  const url = 'http://127.0.0.1:' + port;
  for (let i = 0; i < 150; i++) {
    try {
      await fetch(url);
      break;
    } catch {
      await new Promise(resolve => setTimeout(resolve, 30));
    }
  }
  rpc = new JsonRpcProvider(url, 998, { staticNetwork: true, pollingInterval: 10, cacheTimeout: -1, batchMaxCount: 1 });
  assert.equal(await rpc.send('eth_chainId', []), '0x3e6');
  assert.match(await rpc.send('web3_clientVersion',[]),/anvil/i);
  const [admin, owner, treasury, keeper] = await rpc.listAccounts();
  const send = async tx => (await tx).wait();
  const writer = '0x3333333333333333333333333333333333333333';
  const fee = '0x2b3370ee501b4a559b57d449569354196457d8ab';
  const mock = id => new Contract(toBeHex(id,20),fixture.abi,admin);
  for (const id of [writer,fee,0x801,0x803,0x806,0x809,0x80a,0x80b,0x80c,0x80e,0x80f,0x810,0x813])
    await rpc.send('anvil_setCode',[toBeHex(id,20),fixture.runtime]);
  await send(mock(fee).mint(owner.address));
  async function deploy(name,...args) {
    const {abi,bytecode} = artifacts[name];
    return (await new ContractFactory(abi,bytecode,admin).deploy(...args)).waitForDeployment();
  }
  const feed = await deploy('HyperEVMRead');
  const root = await deploy('AccountFactory',998,feed.target,admin.address,admin.address);
  const spot = await deploy('AccountSpot',root.target);
  const margin = await deploy('AccountMargin',root.target);
  await send(root.getFunction('connect')(spot.target,margin.target));
  const checked = await inspectDeployment({request:({method,params})=>rpc.send(method,params)},root.target,pins);
  assert.equal(checked.spot,spot.target);
  const factory = new Contract(root.target,factoryABI,owner);
  const coder=AbiCoder.defaultAbiCoder();
  async function order(account=predicted) {
    assert.equal(await mock(writer).lastSender(),account);
    const data=await mock(writer).last();
    assert.equal(data.slice(0,10),'0x01000001');
    return [...coder.decode(['uint32','bool','uint64','uint64','bool','uint8','uint128'],'0x'+data.slice(10))].slice(0,6);
  }
  const expiry=(await rpc.getBlock('latest')).timestamp+3600;
  const conditions=[
    {join:0,asset:3,field:0,above:true,value:99999e8},
    {join:1,asset:10712,field:5,above:false,value:1e8},
    {join:1,asset:120007,field:0,above:true,value:20e8},
  ];
  const buy=action('spotBuy',{asset:10712,limit:10e8,budget:2001000000});
  const long=action('long',{asset:120007,limit:20e8,size:1e8,maxUsd:25e8,leverage:3,cross:true});
  const short=action('short',{asset:3,limit:99999e8,size:20000,maxUsd:25e8,leverage:3,cross:true});
  const plan={expiry,trigger:ZeroAddress,stages:[{conditions,actions:[buy,long,short]}]};
  const predicted=await factory.predict(owner.address,0);
  const sign=async (p,index=0,revision=1)=>{
    const {domain,types,message}=approval(998,root.target,owner.address,await factory.predict(owner.address,index),revision,p);
    return owner.signTypedData({...domain,name:'Eave Strategy Account'},types,message);
  };
  const funds = new Contract(checked.market,artifacts.AccountFunds.abi,owner);
  const reject = call => assert.rejects(call, {code:'CALL_EXCEPTION'});
  const child = new Contract(predicted,artifacts.StrategyAccount.abi,owner);
  function data(types,raw,kind) {
    assert.equal(raw.slice(0,10),kind);
    return [...coder.decode(types,'0x'+raw.slice(10))];
  }
  const sent = async (a=predicted) => {
    assert.equal(await mock(writer).lastSender(),a);
    return mock(writer).last();
  };
  const transfer = async () => data(['address','address','uint32','uint32','uint64','uint64'],await sent(),'0x0100000d');
  const spotSend = async () => data(['address','uint64','uint64'],await sent(),'0x01000006');
  const mine = () => rpc.send('evm_mine',[]);
  const sig = await sign(plan);

  await t.test('only the new signed domain and atomic registration are accepted', async () => {
    const old = approval(998,root.target,owner.address,predicted,1,plan);
    await reject(factory.create.staticCall(0,plan,await owner.signTypedData(old.domain,old.types,old.message),true));
    await reject(factory.create.staticCall(0,plan,sig,false));
    const netted = {...plan,stages:[{conditions,actions:[long,long]}]};
    await reject(factory.create.staticCall(0,netted,await sign(netted),true));
    const receipt = await send(factory.create(0,plan,sig,true));
    assert.ok(receipt.gasUsed < 3000000n);
    assert.equal(await root.accountModel(),1n);
    assert.equal(await child.provisioned(),3n);
    for (let i=0;i<3;i++) assert.equal(await child.wallet(i),predicted);
    await reject(child.provision.staticCall(0));
    await reject(child.sendSpot.staticCall(keeper.address,360,1));
    await reject(child.sendCollateral.staticCall(0,0,0,1));
    await reject(child.submit.staticCall(3,true,10,1,true,true,0));
    await reject(spot.provision.staticCall(await child.key(0),10712));
    await reject(funds.connect(keeper).withdrawSpot.staticCall(predicted,360,1));
    const edited = {...plan,expiry:expiry+100};
    await send(child.update(await child.id(),edited,await sign(edited,0,2)));
    assert.equal(await child.revision(),2n);
    assert.equal(await child.wallet(1),predicted);
  });

  const first = await child.key(0);
  const spotIntent = await child.nextIntent();
  await t.test('the account cannot move inventory during Spot settlement',async () => {
    await send(child.connect(keeper).execute(spotIntent));
    assert.deepEqual(await order(),[10712n,true,1000000000n,200000000n,false,3n]);
    await reject(child.execute.staticCall(spotIntent));
    await reject(funds.withdrawSpot.staticCall(predicted,360,1));
    await reject(funds.withdrawPerp.staticCall(predicted,0,0,1,1));
    await reject(funds.moveUSDC.staticCall(predicted,false,1,1));
    await send(mock(0x801).setFill(200000000));
    await send(child.reconcile(spotIntent));
    assert.equal(await spot.reserved(predicted,360),1000000n);
    assert.equal(await funds.available(predicted,360),7999000000n);
  });

  const perpIntent = await child.nextIntent();
  await t.test('an exact debit releases only the paid share, pending sends block further actions',async () => {
    await send(spot.pay(first,360,1));
    assert.deepEqual(await spotSend(),[admin.address,360n,700000n]);
    await mine();
    await reject(funds.acknowledge.staticCall(predicted,1));
    await reject(child.execute.staticCall(perpIntent));
    await reject(funds.withdrawSpot.staticCall(predicted,360,2));
    await send(mock(0x801).setQuoteDebit(700000));
    await send(funds.connect(keeper).acknowledge(predicted,1));
    assert.equal(await spot.reserved(predicted,360),300000n);
    await reject(spot.pay.staticCall(first,360,1));
    await send(funds.withdrawSpot(predicted,360,2));
    assert.deepEqual(await spotSend(),[owner.address,360n,7999000000n]);
    await mine();
    await reject(funds.connect(keeper).acknowledge.staticCall(predicted,2));
    await send(funds.acknowledge(predicted,2));
    await reject(funds.withdrawSpot.staticCall(predicted,360,2));
  });

  await t.test('the same address opens and reduces a Perp, including proof before reconciliation',async () => {
    await send(child.execute(perpIntent));
    assert.deepEqual(await order(),[120007n,true,2000000000n,100000000n,false,3n]);
    await reject(spot.pay.staticCall(first,360,2));
    await reject(funds.withdrawPerp.staticCall(predicted,2,360,5e6,3));
    await send(mock(0x813).setFill(1000));
    await reject(margin.connect(keeper).close.staticCall(perpIntent,1e8,19e8,0,expiry));
    await send(margin.connect(owner).close(perpIntent,1e8,19e8,0,expiry));
    assert.deepEqual(await order(),[120007n,false,1900000000n,100000000n,true,3n]);
    await reject(margin.connect(owner).close.staticCall(perpIntent,1e8,19e8,0,expiry));
    await send(mock(0x813).setFill(0));
    await send(child.reconcile(perpIntent));
    assert.equal(await child.cursor(),2n);
    assert.equal(await margin.royaltyPayer(perpIntent),owner.address);
  });

  await t.test('internal transfers stay on the strategy and external withdrawals return to its owner',async () => {
    await reject(funds.connect(keeper).withdrawPerp.staticCall(predicted,2,360,5e6,3));
    await send(funds.withdrawPerp(predicted,2,360,5e6,3));
    assert.deepEqual(await transfer(),[owner.address,ZeroAddress,2n,2n,360n,500000000n]);
    await send(funds.acknowledge(predicted,3));
    await send(mock(0x801).setNativeSpot(25e8));
    await reject(funds.moveUSDC.staticCall(predicted,true,26e6,4));
    await send(funds.moveUSDC(predicted,true,10e6,4));
    assert.deepEqual(await transfer(),[predicted,ZeroAddress,4294967295n,0n,0n,1000000000n]);
    await send(funds.acknowledge(predicted,4));
    await send(funds.moveUSDC(predicted,false,10e6,5));
    assert.deepEqual(await transfer(),[predicted,ZeroAddress,0n,4294967295n,0n,1000000000n]);
    await send(funds.acknowledge(predicted,5));
    await send(child.execute(await child.nextIntent()));
    assert.deepEqual(await order(),[3n,false,9999900000000n,20000n,false,3n]);
  });

  await t.test('two orders sharing a token reserve both shares, isolated from the first strategy',async () => {
    await send(mock(0x801).setFill(0));
    await send(mock(0x801).setQuoteDebit(0));
    const p = {...plan,stages:[{conditions,actions:[buy,buy]}]};
    await send(factory.create(1,p,await sign(p,1),true));
    const a = await factory.predict(owner.address,1);
    const other = new Contract(a,strategyABI,owner);
    assert.notEqual(a,predicted);
    for (let i=1;i<=2;i++) {
      const intent = await other.nextIntent();
      await send(other.execute(intent));
      await sent(a);
      await send(mock(0x801).setFill(i*200000000));
      await send(other.reconcile(intent));
    }
    assert.equal(await other.status(),3n);
    assert.equal(await spot.reserved(predicted,360),300000n);
    assert.equal(await spot.reserved(a,360),2000000n);
    assert.equal(await funds.available(a,360),5998000000n);
    await send(funds.withdrawSpot(a,360,1));
    assert.deepEqual(data(['address','uint64','uint64'],await sent(a),'0x01000006'),[owner.address,360n,5998000000n]);
  });

  await t.test('an ambiguous fee never auto-retries or strands unrelated balances',async () => {
    const a = await factory.predict(owner.address,1);
    const key = await new Contract(a,strategyABI,owner).key(0);
    await send(funds.acknowledge(a,1));
    await send(spot.pay(key,360,1));
    await send(mock(0x801).setQuoteDebit(1234));
    await reject(funds.acknowledge.staticCall(a,2));
    await reject(funds.quarantine.staticCall(a,2));
    await rpc.send('evm_increaseTime',[1201]);
    await mine();
    await send(funds.quarantine(a,2));
    assert.equal(await funds.busy(a),false);
    await reject(spot.pay.staticCall(key,360,1));
    await reject(funds.connect(keeper).resolveFee.staticCall(key,360,1,2,true));
    await send(funds.resolveFee(key,360,1,2,true));
    assert.equal(await spot.reserved(a,360),2000000n);
    await send(funds.connect(admin).resolveFee(key,360,1,2,true));
    assert.equal(await spot.reserved(a,360),1300000n);
    await reject(spot.pay.staticCall(key,360,1));
  });

  await t.test('GTC cancellation is sent by the strategy and only the owner can request a manual cancel',async () => {
    const sell = action('spotSell',{asset:10712,limit:11e8,budget:200100000,gtc:true,cancelBid:8e8});
    const p = {...plan,stages:[{conditions,actions:[sell]}]};
    await send(factory.create(2,p,await sign(p,2),true));
    const a = await factory.predict(owner.address,2);
    const gtc = new Contract(a,strategyABI,owner);
    await send(gtc.execute(await gtc.nextIntent()));
    const key = await gtc.key(0);
    await send(mock(0x801).setHeld(10000));
    await reject(spot.connect(keeper).cancelOrder.staticCall(key,true));
    await send(spot.connect(owner).cancelOrder(key,true));
    assert.equal((await sent(a)).slice(0,10),'0x0100000b');
    await send(mock(0x801).setHeld(0));
  });

  await t.test('each ratio hedge uses its own inventory, never the signer or a sibling strategy', async () => {
    const hedge = action('hedge',{asset:135,limit:99e8,size:10e8,maxUsd:1000e8,leverage:3,cross:true,ratio:50});
    const p = {...plan,stages:[{conditions,actions:[hedge]}]};
    await send(mock(0x801).setHype(owner.address,20e8));
    for (const index of [3,4]) {
      await send(factory.create(index,p,await sign(p,index),true));
      const a = await factory.predict(owner.address,index);
      const strategy = new Contract(a,strategyABI,owner);
      const intent = await strategy.nextIntent();
      await reject(strategy.execute.staticCall(intent));
      await send(mock(0x801).setHype(a,index * 2e8));
      await send(strategy.execute(intent));
      assert.deepEqual(await order(a),[135n,false,9900000000n,BigInt(index * 1e8),false,3n]);
    }
  });
});
