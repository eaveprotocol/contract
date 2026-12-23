// Offline integration. Only the ephemeral loopback Anvil instance is used.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Contract, ContractFactory, JsonRpcProvider, ZeroAddress, AbiCoder, toBeHex } from 'ethers';
import { compileFiles } from '../scripts/compile.mjs';
import { action, approval, inspectDeployment, factoryABI, strategyABI } from '../scripts/unified-client.mjs';
import artifacts from '../dist/unified/contracts.json' with {type:'json'};
import pins from '../dist/unified/pins.json' with {type:'json'};

test('one factory binds spot, native and HIP-3 markets across fills and exits', async t => {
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
  const root = await deploy('EavefiStrategyFactory',998,feed.target,admin.address,admin.address);
  const spot = await deploy('UnifiedSpot',root.target);
  const margin = await deploy('UnifiedMargin',root.target);
  await send(root.getFunction('connect')(spot.target,margin.target));
  const checked = await inspectDeployment({request:({method,params})=>rpc.send(method,params)},root.target,pins);
  assert.equal(checked.spot,spot.target);
  const factory = new Contract(root.target,factoryABI,owner);
  const coder=AbiCoder.defaultAbiCoder();
  async function order() {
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
    return owner.signTypedData(domain,types,message);
  };
  await t.test('large orders use signed budgets and caps, including royalty reserves', async () => {
    const create = async action => {
      const index = await factory.count(owner.address);
      const p = { ...plan, stages: [{ conditions, actions: [action] }] };
      await send(factory.create(index, p, await sign(p, index), true));
      return new Contract(await factory.predict(owner.address, index), strategyABI, owner);
    };
    const snapshot = await rpc.send('evm_snapshot', []);
    try {
      const sell = action('spotSell', { asset: 10712, limit: 20000e8, budget: 10005000,
        gtc: true, cancelBid: 8e8, cancelAbove: false });
      const large = await create(sell);
      await send(large.execute(await large.nextIntent()));
      assert.deepEqual(await order(), [10712n, false, 2000000000000n, 10000000n, false, 2n]);
      // Reject an E8 notional that cannot be represented in the settlement record.
      await assert.rejects(create({ ...sell, limit: 10000000000000000000n, budget: 200100000 }), { code: 'CALL_EXCEPTION' });
      await assert.rejects(create({ ...sell, limit: 1e8 }), { code: 'CALL_EXCEPTION' });

      const size = 1200000; // 0.012 BTC at a 100,000 mark.
      const capped = await create({ ...short, size, maxUsd: 1100e8 });
      await assert.rejects(capped.execute.staticCall(await capped.nextIntent()), { code: 'CALL_EXCEPTION' });
      const allowed = await create({ ...short, size, maxUsd: 1300e8 });
      const intent = await allowed.nextIntent();
      await send(allowed.execute(intent));
      assert.equal((await margin.receipts(intent)).cap, 1300n * 100000000n);
      assert.equal(await margin.reservedRoyalty(intent), 650000n);
    } finally {
      assert(await rpc.send('evm_revert', [snapshot]));
    }
  });
  const sig=await sign(plan);
  const changed=structuredClone(plan);
  changed.stages[0].actions[1].asset=3;
  await assert.rejects(factory.create.staticCall(0,changed,sig,true));
  for(const asset of [10712,100000,120008]){
    changed.stages[0].actions[1].asset=asset;
    await assert.rejects(factory.create.staticCall(0,changed,await sign(changed),true));
  }
  changed.stages[0].actions[1]={...long,size:100000001};
  await assert.rejects(factory.create.staticCall(0,changed,await sign(changed),true));
  await send(factory.create(0,plan,sig,true));
  const child=new Contract(predicted,strategyABI,owner);
  assert.equal((await child.plan()).stages[0].actions[1].asset,120007n);
  changed.stages[0].actions[1]=short;
  await assert.rejects(child.update.staticCall(await child.id(),changed,await sign(changed,0,2)));
  const [, , prices]=await root.prices([3,10712,120007],[1,2,3]);
  assert.equal(prices[0][0],10000000000000n);
  assert.equal(prices[1][2],1000000000n);
  assert.equal(prices[2][0],2000000000n);
  let intent=await child.nextIntent();
  await send(child.connect(keeper).execute(intent));
  assert.deepEqual(await order(),[10712n,true,1000000000n,200000000n,false,3n]);
  await assert.rejects(child.execute.staticCall(intent));
  const firstKey = await child.key(0);
  assert.equal((await spot.fees(firstKey,360)).recipient,admin.address);
  assert.equal((await spot.fees(firstKey,360)).provider,keeper.address);
  await assert.rejects(root.connect(owner).proposeTreasury.staticCall(treasury.address));
  await send(root.proposeTreasury(treasury.address));
  assert.equal(await root.treasury(),admin.address);
  await assert.rejects(root.connect(keeper).acceptTreasury.staticCall());
  await send(root.connect(treasury).acceptTreasury());
  assert.equal(await root.treasury(),treasury.address);
  assert.equal(await root.pendingTreasury(),ZeroAddress);
  await t.test('a stopped order keeps both fees until each payout is debited', async () => {
    assert.equal(spot.interface.hasFunction('releaseShare'),false);
    assert.equal(spot.interface.hasEvent('ReleasedByRecipient'),false);
    const original=await rpc.send('evm_snapshot',[]);
    // An ambiguous fill requires agreement from the owner and the original recipients.
    const {cloid}=await spot.orders(firstKey);
    await send(mock(0x801).setFill(200000001));
    await rpc.send('evm_increaseTime',[620]);
    await rpc.send('evm_mine',[]);
    await send(spot.connect(owner).retire(firstKey,cloid));
    const fees=async () => {
      const {protocol,reward,settled}=await spot.fees(firstKey,360);
      return [protocol,reward,settled];
    };
    assert.deepEqual(await fees(),[700000n,300000n,false]);
    for(const party of [owner,keeper,admin])
      await send(spot.connect(party).resolveRetired(firstKey,2000000000));
    assert.deepEqual(await fees(),[700000n,300000n,true]);
    const free=await spot.available(firstKey,360);
    const payouts=[[1,admin.address,700000n],[2,keeper.address,300000n]];
    for(const order of [payouts,payouts.toReversed()]){
      const settled=await rpc.send('evm_snapshot',[]);
      let debited=0n;
      const remaining=await fees();
      for(const [part,to,amount] of order){
        await send(spot.pay(firstKey,360,part));
        const data=await mock(writer).last();
        assert.equal(data.slice(0,10),'0x01000006');
        assert.deepEqual([...coder.decode(['address','uint64','uint64'],'0x'+data.slice(10))],[to,360n,amount]);
        const {height}=await spot.pending(firstKey,360);
        await rpc.send('evm_mine',[]);
        await assert.rejects(spot.acknowledge.staticCall(firstKey,360,height),{code:'CALL_EXCEPTION'});
        assert.deepEqual(await fees(),remaining);
        debited+=amount;
        await send(mock(0x801).setQuoteDebit(debited));
        await send(spot.acknowledge(firstKey,360,height));
        remaining[part-1]=0n;
        assert.deepEqual(await fees(),remaining);
        assert.equal(await spot.available(firstKey,360),free);
        await assert.rejects(spot.pay.staticCall(firstKey,360,part),{code:'CALL_EXCEPTION'});
      }
      assert(await rpc.send('evm_revert',[settled]));
    }
    assert(await rpc.send('evm_revert',[original]));
  });
  await send(mock(0x801).setFill(200000000));
  await send(child.reconcile(intent));
  assert.equal(await child.cursor(),1n);
  assert.equal((await spot.fees(firstKey,360)).recipient,admin.address);
  assert.equal((await spot.fees(firstKey,360)).provider,keeper.address);
  intent=await child.nextIntent();
  await send(child.execute(intent));
  assert.deepEqual(await order(),[120007n,true,2000000000n,100000000n,false,3n]);
  assert.equal((await margin.receipts(intent)).recipient,treasury.address);
  await send(mock(0x813).setFill(1000));
  await send(child.reconcile(intent));
  assert.equal(await child.cursor(),2n);
  const wallet=new Contract(await child.wallet(1),artifacts.MarketMarginWallet.abi,owner);
  await assert.rejects(wallet.connect(keeper).closeLong.staticCall(1e8,19e8,0,expiry));
  await send(wallet.closeLong(1e8,19e8,0,expiry));
  assert.deepEqual(await order(),[120007n,false,1900000000n,100000000n,true,3n]);
  await send(mock(0x813).setFill(0));
  intent=await child.nextIntent();
  await send(child.execute(intent));
  assert.deepEqual(await order(),[3n,false,9999900000000n,20000n,false,3n]);
  await assert.rejects(wallet.connect(keeper).withdrawVenue.staticCall(360,5e6,1));
  await send(wallet.withdrawVenue(360,5e6,1));
  const withdrawal=await mock(writer).last();
  assert.equal(withdrawal.slice(0,10),'0x0100000d');
  assert.deepEqual([...coder.decode(['address','address','uint32','uint32','uint64','uint64'],
    '0x'+withdrawal.slice(10))],[owner.address,ZeroAddress,2n,2n,360n,500000000n]);
  await assert.rejects(wallet.withdrawVenue.staticCall(360,5e6,2));

  const second={...plan,stages:[{conditions,actions:[action('spotSell',{asset:10712,limit:11e8,
    budget:200100000,gtc:true,cancelBid:8e8,cancelAbove:false})]}]};
  await send(factory.create(1,second,await sign(second,1),true));
  const gtc=new Contract(await factory.predict(owner.address,1),strategyABI,owner);
  await send(gtc.execute(await gtc.nextIntent()));
  assert.deepEqual(await order(),[10712n,false,1100000000n,200000000n,false,2n]);
  const key = await gtc.key(0);
  await send(mock(0x801).setHeld(10000));
  await assert.rejects(spot.connect(keeper).cancelOrder.staticCall(key,true));
  await send(spot.connect(owner).cancelOrder(key,true));
  const cancel=await mock(writer).last();
  assert.equal(cancel.slice(0,10),'0x0100000b');
  assert.equal(coder.decode(['uint32','uint128'],'0x'+cancel.slice(10))[0],10712n);
  await send(mock(0x801).setHeld(0));

  const third={...plan,stages:[{conditions,actions:[{...buy,gainBps:500}]}]};
  await send(factory.create(2,third,await sign(third,2),true));
  const tp=new Contract(await factory.predict(owner.address,2),strategyABI,owner);
  intent=await tp.nextIntent();
  await send(tp.execute(intent));
  await send(mock(0x801).setFill(400000000));
  await send(tp.reconcile(intent));
  const armed=await spot.orders(await tp.key(0));
  assert.equal(armed.exit,true);
  assert.equal(armed.price,1050000000n);
  assert.equal(armed.size % 10000n,0n);
  assert(armed.size<200000000n);
  await assert.rejects(tp.execute.staticCall(await tp.nextIntent()));

  const isolated={...plan,stages:[{conditions,actions:[{...long,cross:false}]}]};
  await send(factory.create(3,isolated,await sign(isolated,3),true));
  const mismatch=new Contract(await factory.predict(owner.address,3),strategyABI,owner);
  await assert.rejects(mismatch.execute.staticCall(await mismatch.nextIntent()));
});
