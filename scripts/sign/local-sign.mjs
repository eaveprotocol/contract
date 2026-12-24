import { target as net } from './network.mjs';
import { BlockSignFailure } from './block-mode.mjs';

const main = net.hex, local = '0x539', rpc = 'http://127.0.0.1:8545';
const switchTo = (ask,chainId) => ask('wallet_switchEthereumChain',[{chainId}]);
const delay = ms => new Promise(resolve => setTimeout(resolve,ms));

async function confirmNetwork(ask,chain) {
  for (let i = 0; i < 12; ++i) {
    if (await ask('eth_chainId') === chain) return;
    await delay(150);
  }
  throw Error('Could not verify network switch.');
}

export async function returnToMain(ask) {
  const id = await ask('eth_chainId');
  if (id === main) return;
  if (id !== local) throw Error('Return to HyperEVM ' + net.id + ' in your wallet.');
  await switchTo(ask,main);
  await confirmNetwork(ask,main);
}

async function enterDevnet(ask) {
  try {
    await switchTo(ask,local);
  } catch (error) {
    if (Number(error?.code) !== 4902 && Number(error?.data?.originalError?.code) !== 4902) throw error;
    await ask('wallet_addEthereumChain',[{
      chainId:local, chainName:'Local Anvil 1337', rpcUrls:[rpc],
      nativeCurrency:{name:'Ether',symbol:'ETH',decimals:18},
    }]);
    const chain = await ask('eth_chainId');
    if (chain === main) await switchTo(ask,local);
  }
  await confirmNetwork(ask,local);
}

// Both operations require the actual local chain and the original address.
// Do not release any result until the main network has been restored.
async function onLocalChain({ask,check,status,stranded}, operation) {
  status('Preparing local chain. No transaction will be sent.');
  const response = await fetch('/local-chain', {
    method:'POST',headers:{'Content-Type':'application/json'},body:'{}',
    redirect:'error',credentials:'omit',signal:AbortSignal.timeout(15000),
  });
  const node = await response.json();
  if (!response.ok) throw Error(node.error || 'Local chain failed to start.');
  if (node.chainId !== local || node.rpc !== rpc || !/^0x[0-9a-f]{64}$/.test(node.genesis))
    throw Error('Local chain unverified. No signature requested.');
  await check(main);
  const verify = async () => {
    await check(local);
    const genesis = await ask('eth_getBlockByNumber',['0x0',false]);
    if (genesis?.hash !== node.genesis || BigInt(genesis.number ?? -1) !== 0n)
      throw Error('Network 1337 differs from this PC’s chain. Settings withheld.');
    await check(local);
  };
  let result;
  try {
    status('Confirm Local Anvil 1337 in MetaMask. Local address ' + rpc + '.');
    try { await enterDevnet(ask); }
    catch (error) {
      if (Number(error?.code) === 4001) throw Error('Local switch cancelled. Settings withheld.');
      throw Error('Local switch failed. Settings withheld.');
    }
    await verify();
    result = await operation();
    await verify();
  } finally {
    status('Verify return to HyperEVM ' + net.id + '.');
    try { await returnToMain(ask); }
    catch {
      stranded();
      throw Error('Return to HyperEVM ' + net.id + ' unverified. Settings withheld. Restore the network first.');
    }
  }
  await check(main);
  return result;
}

export async function signOnDevnet(options) {
  return onLocalChain(options, async () => {
    options.status('Sign one setting only. Check the full connectionId and cancel on any warning.');
    try { return await options.sign(); }
    catch (error) { throw new BlockSignFailure(error); }
  });
}

// MetaMask #47773: after adding a chain, eth_accounts may still expose the
// address even if its chain-specific grant is empty. This operation requires
// a separate click, requests only account access and cannot call a signer.
export async function reconnectOnDevnet(options) {
  await onLocalChain(options, async () => {
    options.status('Reconnect only the current address in MetaMask. No signatures or transaction approvals required.');
    let result;
    try {
      result = await options.ask('wallet_requestPermissions',[{eth_accounts:{}}]);
    } catch (error) {
      if (Number(error?.code) === 4001) throw Error('Reconnection cancelled. No signature requested.');
      throw Error('MetaMask reconnection failed. Check site permissions.');
    }
    if (!Array.isArray(result) || !result.some(item => item?.parentCapability === 'eth_accounts'))
      throw Error('Existing account unverified. No signature requested.');
  });
}
