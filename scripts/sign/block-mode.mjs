import { Signature, ZeroAddress, concat, getAddress, keccak256, toBeHex, toUtf8Bytes, verifyTypedData } from 'ethers';

// Mirrors use_big_blocks and action_hash in the official Hyperliquid Python SDK.
// HyperCore mainnet uses source "a" and an Exchange signing domain of 1337.
// All deployment transactions remain on 999. Block settings are signed separately.
const domain = {name:'Exchange', version:'1', chainId:1337, verifyingContract:ZeroAddress};
const types = {
  Agent:[{name:'source',type:'string'},{name:'connectionId',type:'bytes32'}],
};
const domainFields = [
  {name:'name',type:'string'}, {name:'version',type:'string'},
  {name:'chainId',type:'uint256'}, {name:'verifyingContract',type:'address'},
];
const lifetime = 300000;

// The injected MetaMask provider requires the typed domain to match the active
// network. Capability hint only. A provider name is not a trust boundary.
export function metaMaskProvider(info, provider) {
  if (info?.rdns) return /^io\.metamask(?:\.flask)?$/i.test(info.rdns);
  return /^metamask(?: flask)?$/i.test(info?.name ?? '') ||
    (provider?.isMetaMask === true && !provider.isRabby && !provider.isOkxWallet);
}

function errorDetails(error) {
  // Never copy a provider's raw payload, URLs or signature into the page.
  const causes = [error, error?.data?.originalError, error?.error, error?.cause, error?.data];
  const codes = causes.map(e => e?.code).filter(c => /^-?\d{1,8}$/.test(String(c))).map(Number);
  const messages = causes.map(e => typeof e === 'string' ? e : e?.message)
    .filter(s => typeof s === 'string').map(s => s.slice(0,512)).join(' ');
  const code = codes.find(c => [4001,4100,4200,4900,4901,-32002,-32601,-32602].includes(c)) ?? codes[0];
  return {code, messages};
}

// Distinguish a failed signature from failures reading the account or switching chains.
export class BlockSignFailure extends Error {
  constructor(error) {
    super(blockSignError(error));
    this.code = errorDetails(error).code;
  }
}

export function blockSignError(error) {
  const {code,messages} = errorDetails(error);
  const reasons = {
    4001:'Signature cancelled in wallet.',
    4100:'Wallet did not authorize this settings signature.',
    4200:'Wallet does not support this signature format.',
    4900:'Wallet disconnected. Check the connection.',
    4901:'Check that the wallet is on HyperEVM 999.',
    '-32002':'Wallet request pending. Do not send duplicates.',
    '-32601':'Wallet does not support eth_signTypedData_v4.',
    '-32602':'Wallet rejected the signing data format.',
  };
  const mismatch = /must match the active chainId|chain.?id mismatch|chain.?id does not match/i.test(messages);
  const reason = mismatch && code !== 4001
    ? 'Wallet rejected domain 1337 due to network mismatch. Verify return to HyperEVM 999.'
    : reasons[code] ?? 'Wallet failed to sign for HyperCore. Stop if warned.';
  return reason + ' No settings request was sent.' + (code === undefined ? '' : ' (wallet error ' + code + ')');
}

const shortString = text => {
  const bytes = toUtf8Bytes(text);
  if (bytes.length > 31) throw Error('Unexpected MessagePack field');
  return new Uint8Array([0xa0 + bytes.length,...bytes]);
};

export function blockPreference(enabled, nonce) {
  if (typeof enabled !== 'boolean' || !Number.isSafeInteger(nonce) || nonce < 0 ||
      !Number.isSafeInteger(nonce + lifetime)) throw Error('Check the large block setting.');
  const action = {type:'evmUserModify',usingBigBlocks:enabled};
  const expiresAfter = nonce + lifetime;
  // MessagePack map with exactly two fields, then uint64 nonce, no vault, expiry marker and timestamp.
  const encoded = new Uint8Array([0x82,...shortString('type'),...shortString(action.type),
    ...shortString('usingBigBlocks'),enabled ? 0xc3 : 0xc2]);
  const message = {source:'a',connectionId:keccak256(concat([
    encoded,toBeHex(nonce,8),'0x0000',toBeHex(expiresAfter,8),
  ]))};
  const typed = {domain,types:{...types,EIP712Domain:domainFields},primaryType:'Agent',message};
  return {action,nonce,expiresAfter,typed};
}

export function preferenceBody(enabled,nonce,account,signature,now = Date.now()) {
  const {action,expiresAfter,typed} = blockPreference(enabled,nonce);
  if (now < nonce || now >= expiresAfter) throw Error('Settings request expired. Review again.');
  const sig = Signature.from(signature);
  if (verifyTypedData(domain,types,typed.message,sig) !== getAddress(account))
    throw Error('Signer or setting mismatch. Request withheld.');
  return {action,nonce,signature:{r:sig.r,s:sig.s,v:sig.v},vaultAddress:null,expiresAfter};
}
