import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Wallet, ZeroAddress } from 'ethers';
import { blockPreference, preferenceBody, metaMaskProvider, blockSignError, BlockSignFailure } from '../scripts/sign/block-mode.mjs';

const nonce = 1700000000123;
const expiresAfter = nonce + 300000;
test('MetaMask unauthorized signatures preserve their code for explicit account reconnection', () => {
  const failure = new BlockSignFailure({code:-32603,data:{originalError:{code:'4100',message:'private data'}}});
  assert.equal(failure.code,4100);
  assert.match(failure.message,/did not authorize/);
  assert.doesNotMatch(failure.message,/private data/);
  assert.equal(new BlockSignFailure({code:4001}).code,4001);
});
test('MetaMask compatibility checks selected provider, prioritizing EIP-6963 over legacy hints', () => {
  assert(metaMaskProvider({rdns:'io.metamask'}, {}));
  assert(metaMaskProvider({name:'MetaMask'}, {}));
  assert(metaMaskProvider(undefined, {isMetaMask:true}));
  assert(!metaMaskProvider({rdns:'io.rabby'}, {isMetaMask:true}));
  assert(!metaMaskProvider(undefined, {isMetaMask:true,isRabby:true}));
  assert(!metaMaskProvider(undefined, {}));
});
test('block request errors preserve actionable codes without revealing wallet content', () => {
  const msg = 'Provided chainId "1337" must match the active chainId "999"';
  for (const [e,expected] of [
    [{code:-32603,data:{originalError:{message:msg,code:-32602}}},/1337.*999/],
    [{code:'4001'},/cancelled/], [{cause:{code:4200}},/support/], [{error:{code:-32002}},/pending/],
    [{code:-32602},/format/], [{code:4900},/connect/], [null,/failed/],
  ]) {
    const text = blockSignError(e);
    assert.match(text,expected);
    assert.match(text,/was sent/);
  }
  assert.doesNotMatch(blockSignError({code:-32602}), /1337/);
  assert.doesNotMatch(blockSignError({message:'private sample data',code:'https://sample'}), /sample/);
});
// Independent MessagePack and Keccak-256 vectors for the SDK's two allowed actions.
for (const [enabled,connectionId] of [
  [true, '0x903f997f1bb1a6c0f24463dfafd3c955eba2c4236a558cf497ec530f699ab642'],
  [false,'0x922cf5001092ed5d458951fd8e3fab97439820568755ab193f2c8c8dc6972569'],
]) {
  test('fixed HyperCore block preference ' + enabled, async () => {
    const {typed} = blockPreference(enabled, nonce);
    assert.deepEqual(typed.domain,{name:'Exchange',chainId:1337,version:'1',verifyingContract:ZeroAddress});
    assert.equal(typed.primaryType,'Agent');
    assert.deepEqual(typed.message,{source:'a',connectionId});
    const local = Wallet.createRandom();
    const signature = await local.signTypedData(typed.domain,{Agent:typed.types.Agent},typed.message);
    const payload = preferenceBody(enabled,nonce,local.address,signature,nonce+1);
    assert.deepEqual(Object.keys(payload).sort(),['action','expiresAfter','nonce','signature','vaultAddress']);
    assert.deepEqual(payload.action,{type:'evmUserModify',usingBigBlocks:enabled});
    assert.equal(payload.vaultAddress,null);
    assert.equal(payload.nonce,nonce);
    assert.equal(payload.expiresAfter,expiresAfter);
    assert([27,28].includes(payload.signature.v));
    assert.throws(() => preferenceBody(!enabled,nonce,local.address,signature,nonce+2));
    assert.throws(() => preferenceBody(enabled,nonce,ZeroAddress,signature,nonce+2));
    assert.throws(() => preferenceBody(enabled,nonce+1,local.address,signature,nonce+2));
    assert.throws(() => preferenceBody(enabled,nonce,local.address,signature,expiresAfter));
    assert.throws(() => preferenceBody(enabled,nonce,local.address,signature,nonce-1));
  });
}
test('block preference rejects arbitrary action objects, strings and malformed timestamps', () => {
  for (const x of [null,1,0,'true','false',{}, {type:'evmUserModify'}])
    assert.throws(() => blockPreference(x,nonce));
  for (const x of [-1,NaN,Infinity,0.5,'0',Number.MAX_SAFE_INTEGER])
    assert.throws(() => blockPreference(true,x));
});
