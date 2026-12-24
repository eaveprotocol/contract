import { target as net } from './network.mjs';
import { blockPreference, preferenceBody, metaMaskProvider, blockSignError } from './block-mode.mjs';
import { signOnDevnet, reconnectOnDevnet, returnToMain } from './local-sign.mjs';
const $ = id => document.getElementById(id);
const steps = [...document.querySelectorAll('li')];
const providers = [];
const metaMask = new WeakSet();
let settingsOnly = false, currentMode, recordSnapshot;
let reconnected = false;
let wallet, state, preview, busy = false;
let blockDraft = null;
let pauseRequested = false;
const same = (a,b) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();
const isHash = value => /^0x[0-9a-f]{64}$/.test(value);
const key = () => 'eavefi.deploy.' + net.id + '.v1.' + state.deployer;
const save = () => localStorage.setItem(key(), JSON.stringify(state));
const ask = (method, params = []) => wallet.request({method,params});
const message = (value, failed = false) => {
  $('status').textContent = value;
  $('status').hidden = !value;
  $('status').classList.toggle('error',failed);
};
function register(provider, info) {
  if (!provider?.request || providers.includes(provider)) return;
  if (metaMaskProvider(info,provider)) metaMask.add(provider);
  providers.push(provider);
  $('provider').add(new Option(info?.name || 'Browser wallet', String(providers.length - 1)));
  $('provider').hidden = providers.length < 2;
}
window.addEventListener('eip6963:announceProvider', e => register(e.detail?.provider, e.detail?.info));
window.dispatchEvent(new Event('eip6963:requestProvider'));

async function guard(expected = net.hex) {
  const chain = await ask('eth_chainId');
  const [account] = await ask('eth_accounts');
  if (chain !== expected || !same(account,state.deployer))
    throw Error('Wallet or network changed. Return to the original wallet and HyperEVM ' + net.id + '.');
}
function run(fn) {
  return async () => {
    if (busy) return;
    busy = true;
    for (const el of document.querySelectorAll('button, select, input, textarea')) el.disabled = true;
    try { await fn(); }
    catch (error) {
      const denied = blockDraft?.local && error?.code === 4100;
      if (!preview?.verified) preview = null;
      resetBlockReview();
      $('pause').hidden = true;
      $('details').hidden = true;
      if (denied && !reconnected) $('reconnectPanel').open = true;
      if (denied && reconnected)
        message('MetaMask still denied signing on 1337 after reconnection (4100). Settings withheld. Do not retry signing.',true);
      else message(error.code === 4001 ? 'Wallet request cancelled.' : error.message, true);
    } finally {
      busy = false;
      for (const el of document.querySelectorAll('button, select, input, textarea')) el.disabled = false;
      $('sign').disabled = !$('consent').checked || !preview?.request;
      $('reconnectConsent').checked = false;
      $('reconnect').disabled = true;
      updateConsent();
    }
  };
}
async function inspect(record) {
  const {deployer,nonce,hashes} = record;
  const response = await fetch('/review', {
    method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({deployer,nonce,hashes}), redirect:'error',
  });
  const result = await response.json();
  if (!response.ok) throw Error(result.error);
  if (result.step !== hashes.length || (nonce !== null && result.nonce !== nonce))
    throw Error('Verification differs from saved records.');
  return result;
}
function recordView() {
  $('start').value = state.nonce ?? '';
  $('saved').value = state.hashes.join('\n');
  $('backup').hidden = state.nonce === null;
}
async function readBlockMode() {
  const response = await fetch('/block-mode', {
    method:'POST', headers:{'Content-Type':'application/json'}, redirect:'error',
    body:JSON.stringify({deployer:state.deployer}),
  });
  const data = await response.json();
  if (!response.ok || typeof data.enabled !== 'boolean') throw Error('Large block status unknown.');
  return data.enabled;
}
function resetBlockReview() {
  blockDraft = null;
  $('blockReview').hidden = true;
  $('blockConsent').checked = false;
  $('networkConsent').checked = false;
  $('blockPrepare').hidden = !$('restoreNetwork').hidden;
  $('reconnectPanel').hidden = !metaMask.has(wallet) || !$('restoreNetwork').hidden || reconnected;
}
function blockView(enabled) {
  resetBlockReview();
  currentMode = enabled;
  $('blocks').hidden = false;
  $('blockState').textContent = enabled ? 'On' : 'Off';
  $('blockHint').textContent = enabled ?
    'All HyperEVM transactions for this wallet use large blocks. Restore the original setting after deployment.' :
    'Enable large blocks to deploy large contracts. Approve deployment separately.';
  $('blockPrepare').textContent = enabled ? 'Disable large blocks' : 'Enable large blocks';
}
const wantsBigBlocks = () => settingsOnly ? !currentMode : !pauseRequested && state.hashes.length < 5;
$('pauseDeploy').onclick = run(async () => {
  await guard();
  blockGuard();
  if (!preview?.request || state.unknown) return;
  if (!await readBlockMode()) return refresh();
  pauseRequested = true;
  preview = null;
  $('pause').hidden = $('details').hidden = true;
  $('consent').checked = false;
  $('title').textContent = 'Pause deployment';
  $('desc').textContent = 'Review and separately sign below to disable large blocks.';
  blockView(true);
});
function blockGuard() {
  if (state.unknown || localStorage.getItem(key()) !== (settingsOnly ? recordSnapshot : JSON.stringify(state)))
    throw Error('Review wallet deployment history.');
}
function canReconnect() {
  return metaMask.has(wallet) && !blockDraft && !reconnected && $('restoreNetwork').hidden &&
    !$('blocks').hidden && !$('reconnectPanel').hidden && $('reconnectPanel').open && $('reconnectConsent').checked;
}
$('reconnectPanel').ontoggle = () => {
  if (!$('reconnectPanel').open) {
    $('reconnectConsent').checked = false;
    $('reconnect').disabled = true;
  }
};
$('reconnectConsent').onchange = () => { $('reconnect').disabled = busy || !canReconnect(); };
$('reconnect').onclick = run(async () => {
  if (!canReconnect()) return;
  const address = state.deployer;
  const check = async expected => {
    await guard(expected);
    blockGuard();
    if (!canReconnect() || state.deployer !== address || $('account').textContent !== address)
      throw Error('Reconnection stopped. Check original address.');
  };
  await check();
  await reconnectOnDevnet({ask,check,status:message,
    stranded:() => { $('restoreNetwork').hidden = false; }});
  const enabled = await readBlockMode();
  await check();
  reconnected = true;
  $('reconnectPanel').open = false;
  blockView(enabled);
  if (settingsOnly || enabled !== wantsBigBlocks()) {
    message('Account reconnected on ' + net.id + '. Large blocks unchanged. Use the settings button to change them.');
  } else await refresh();
});
$('restoreNetwork').onclick = run(async () => {
  await returnToMain(ask);
  await guard();
  $('restoreNetwork').hidden = true;
  await refresh();
});
$('blockPrepare').onclick = run(async () => {
  await guard();
  blockGuard();
  const enable = wantsBigBlocks();
  if (await readBlockMode() === enable) return refresh();
  await guard();
  const draft = blockPreference(enable,Date.now());
  blockDraft = {enabled:enable,nonce:draft.nonce,account:state.deployer,local:metaMask.has(wallet)};
  $('reconnectPanel').open = false;
  $('reconnectPanel').hidden = true;
  $('localNetwork').hidden = !blockDraft.local;
  $('networkConsent').checked = false;
  $('blockAction').textContent = JSON.stringify(draft.action);
  $('blockId').textContent = draft.typed.message.connectionId;
  $('blockExpiry').textContent = 'Request ' + draft.nonce + ' · Signature expires ' +
    new Date(draft.expiresAfter).toLocaleTimeString('en-US') + ' (5 min)';
  $('blockConsent').checked = false;
  $('blockPrepare').hidden = true;
  $('blockSign').textContent = enable ? 'Sign to enable large blocks' : 'Sign to disable large blocks';
  $('blockReview').hidden = false;
  message('');
});
const consented = () => blockDraft && $('blockConsent').checked &&
  (!blockDraft.local || $('networkConsent').checked) && $('restoreNetwork').hidden;
function updateConsent() { $('blockSign').disabled = busy || !consented(); }
$('blockConsent').onchange = $('networkConsent').onchange = updateConsent;
$('blockSign').onclick = run(async () => {
  if (!consented()) return;
  const {enabled,nonce,account,local} = blockDraft;
  const {typed,expiresAfter,action} = blockPreference(enabled,nonce);
  const check = async expected => {
    await guard(expected);
    blockGuard();
    if (!consented() || Date.now() >= expiresAfter || Date.now() < nonce || account !== state.deployer ||
        enabled !== wantsBigBlocks() || $('blockId').textContent !== typed.message.connectionId ||
        $('blockAction').textContent !== JSON.stringify(action) || $('account').textContent !== account)
      throw Error('Request changed or expired. Review again.');
  };
  await check();
  if (await readBlockMode() === enabled) return refresh();
  await check();
  const sign = () => ask('eth_signTypedData_v4',[account,JSON.stringify(typed)]);
  let signature;
  if (local) {
    signature = await signOnDevnet({ask,check,sign,status:message,
      stranded:() => { $('restoreNetwork').hidden = false; }});
  } else {
    message('Verify connectionId in your wallet. Cancel on any risk warning.');
    try { signature = await sign(); }
    catch (error) { throw Error(blockSignError(error)); }
  }
  await check();
  if (await readBlockMode() === enabled) return refresh();
  await check();
  const body = preferenceBody(enabled,nonce,account,signature);
  resetBlockReview();
  $('blocks').hidden = true;
  message('Submitting once to Hyperliquid and checking the result.');
  let result;
  try {
    const response = await fetch(net.exchange, {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body),
      credentials:'omit', redirect:'error', referrerPolicy:'no-referrer', signal:AbortSignal.timeout(15000),
    });
    if (!response.ok) throw Error();
    result = await response.json();
  } catch {
    throw Error('Official API response unknown. Check status without signing again.');
  }
  if (result?.status !== 'ok')
    throw Error('Request rejected. ' + (typeof result?.response === 'string' ? result.response.slice(0,160) : 'Check settings status.'));
  for (let attempt = 0; attempt < 10; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve,1500));
    await guard();
    if (await readBlockMode() === enabled) {
      if (settingsOnly) {
        blockView(enabled);
        message('Large blocks ' + (enabled ? 'On' : 'Off') + ' · Confirmed on HyperEVM ' + net.id + '. No deployment transaction sent.');
        return;
      }
      if (enabled) return refresh();
      if (pauseRequested) {
        $('desc').textContent = 'Large blocks disabled. Check deployment later to resume.';
        message('');
        return;
      }
      message('Large blocks disabled. Save deployment and verification records.');
      return;
    }
  }
  throw Error('Change unconfirmed. Check status later without signing again.');
});
async function refresh(restored) {
  resetBlockReview();
  pauseRequested = false;
  $('pause').open = false;
  $('pause').hidden = true;
  $('blocks').hidden = true;
  $('details').hidden = $('download').hidden = true;
  $('consent').checked = false;
  preview = null;
  await guard();
  $('restoreNetwork').hidden = true;
  if (settingsOnly) {
    $('title').textContent = 'Large block settings';
    $('desc').textContent = 'Only inspect and change large blocks for this address. No deployment or trading delegation.';
    message('Checking settings through the official RPC.');
    const enabled = await readBlockMode();
    await guard();
    recordSnapshot = localStorage.getItem(key());
    if (recordSnapshot && JSON.parse(recordSnapshot).unknown)
      throw Error('Check previous deployment submission first. Settings unchanged.');
    blockView(enabled);
    message('');
    return;
  }
  if (state.unknown && !restored) {
    $('recovery').open = true;
    throw Error('Submission unclear. Restore with the hash from wallet history. Use existing records alone only if definitely unsent.');
  }
  message('Checking nonce, code, receipts and gas.');
  const before = localStorage.getItem(key());
  if (before && before !== JSON.stringify(state)) throw Error('Changed in another tab. Reload.');
  const report = await inspect(restored ?? state);
  await guard();
  if (before !== localStorage.getItem(key())) throw Error('Changed in another tab. Reload.');
  state = { ...(restored ?? state), nonce:report.nonce, unknown:false };
  save();
  preview = report;
  recordView();
  $('recovery').open = false;
  const { step, binding, request } = report;
  $('progress').textContent = step + ' / 5';
  steps.forEach((item,i) => item.className = i < step ? 'done' : i === step ? 'current' : '');
  if (report.verified) {
    $('title').textContent = 'Deployment and connections verified';
    $('desc').textContent = 'Factory ' + binding.factory;
    $('download').hidden = false;
    if (await readBlockMode()) blockView(true);
    message('Verified code and connections for six contracts. Save deployment and verification records.');
    return;
  }
  if (report.needsBigBlocks) {
    $('title').textContent = 'Configure large blocks';
    $('desc').textContent = 'Check HyperCore settings first. No deployment in this step.';
    blockView(false);
    message('');
    return;
  }
  $('title').textContent = 'Step ' + (step+1) + ' · ' + steps[step].querySelector('b').textContent;
  $('desc').textContent = step === 4 ? 'Verified six contracts and connection order. Modules cannot change after connection.' :
    report.name + ' contract creation. Value 0 HYPE plus gas.';
  $('target').textContent = step === 4 ? 'Target factory' : 'Expected address';
  $('address').textContent = report.address;
  $('modules').hidden = step !== 4;
  for (const k of ['spot','margin']) $(k).textContent = binding[k];
  $('nonce').textContent = Number(request.nonce);
  $('balance').textContent = report.balance;
  $('cost').textContent = report.estimated + ' HYPE';
  $('limit').textContent = report.ceiling + ' HYPE';
  $('hash').textContent = report.dataHash;
  $('gas').textContent = Number(request.gas).toLocaleString('en-US') + ' gas';
  $('terms').textContent = step === 4 ? 'I verified the spot and margin address order.' :
    'I verified the ' + net.label + ' deployment address, fee recipient and gas.';
  $('details').hidden = false;
  $('pause').hidden = false;
  $('sign').textContent = step === 4 ? 'Review connection in wallet' : 'Review deployment in wallet';
  message('');
}
async function connect(only) {
  settingsOnly = only;
  if (!providers.length) register(window.ethereum);
  wallet = providers[Number($('provider').value)];
  if (!wallet) throw Error('Open this address in a browser with a wallet extension.');
  const [account] = await ask('eth_requestAccounts');
  if ((await ask('eth_chainId')) !== net.hex) {
    try { await ask('wallet_switchEthereumChain',[{chainId:net.hex}]); }
    catch (error) {
      if (error.code !== 4902) throw error;
      await ask('wallet_addEthereumChain',[{chainId:net.hex,chainName:net.name,
        nativeCurrency:{name:'HYPE',symbol:'HYPE',decimals:18},rpcUrls:[net.rpc]}]);
      await ask('wallet_switchEthereumChain',[{chainId:net.hex}]);
    }
  }
  if (!/^0x[0-9a-f]{40}$/i.test(account)) throw Error('Check wallet address.');
  state = {deployer:account.toLowerCase(),nonce:null,hashes:[],unknown:false};
  await guard();
  const saved = JSON.parse(localStorage.getItem(key()));
  if (!settingsOnly && saved && saved.deployer === state.deployer) state = saved;
  $('initial').hidden = true;
  $('active').hidden = false;
  $('account').textContent = state.deployer;
  if (settingsOnly) {
    $('headline').textContent = 'Large block settings';
    $('deploymentNote').hidden = $('deploymentSteps').hidden = $('intro').hidden = true;
    $('settingsSteps').hidden = false;
    $('role').textContent = 'Wallet to configure';
    $('check').textContent = 'Check large blocks';
    $('recovery').hidden = true;
    $('home').hidden = false;
    $('progress').textContent = 'Settings only';
    return refresh();
  }
  $('title').textContent = 'Check deployment readiness';
  $('desc').textContent = 'Resume only with the connected wallet.';
  recordView();
  await refresh();
}
$('connect').onclick = run(() => connect(false));
$('blockOnly').onclick = run(() => connect(true));
$('home').onclick = () => location.reload();
$('consent').onchange = () => { $('sign').disabled = busy || !$('consent').checked || !preview?.request; };
$('check').onclick = run(() => refresh());
$('restore').onclick = run(async () => {
  if (settingsOnly) return;
  if (!$('start').value) throw Error('Enter starting nonce.');
  const nonce = Number($('start').value);
  const hashes = $('saved').value.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (!hashes.every(isHash) || hashes.length > 5 || !Number.isSafeInteger(nonce) || nonce < 0)
    throw Error('Check nonce and hash format.');
  if (state.hashes.length && (nonce !== state.nonce || hashes.length < state.hashes.length))
    throw Error('Existing deployment records are required.');
  await refresh({deployer:state.deployer,nonce,hashes,unknown:false});
});
$('sign').onclick = run(async () => {
  if (settingsOnly || !preview?.request || !$('consent').checked || state.unknown) return;
  const shown = preview;
  $('consent').checked = false;
  message('Rechecking deployment before signing.');
  await guard();
  const latest = await inspect(state);
  const tx = shown.request;
  if (latest.dataHash !== shown.dataHash || latest.address !== shown.address ||
      latest.request.nonce !== tx.nonce || BigInt(latest.gasEstimate) > BigInt(tx.gas) ||
      BigInt(latest.baseFee) > BigInt(tx.maxFeePerGas) ||
      BigInt(latest.balanceWei) < BigInt(tx.gas) * BigInt(tx.maxFeePerGas))
    throw Error('Transaction changed. Check deployment again.');
  const submit = async () => {
    await guard();
    const pending = await ask('eth_getTransactionCount',[state.deployer,'pending']);
    if (BigInt(pending) !== BigInt(tx.nonce)) throw Error('Check pending wallet transactions.');
    await guard();
    if (localStorage.getItem(key()) !== JSON.stringify(state)) throw Error('Deployment record changed in another tab. Reload.');
    state.unknown = true;
    save();
    message('Review in wallet. Approval submits to ' + net.label + '.');
    let hash;
    try { hash = await ask('eth_sendTransaction',[tx]); }
    catch (error) {
      if (error.code === 4001) { state.unknown = false; save(); throw error; }
      throw Error('Submission unknown. Check wallet history for the hash without signing again.');
    }
    if (!isHash(hash)) throw Error('Check wallet history for the hash.');
    state.hashes.push(hash);
    state.unknown = false;
    recordView();
    save();
    preview = null;
    $('pause').hidden = true;
    $('details').hidden = true;
    $('title').textContent = 'Submitted · Awaiting confirmation';
    $('desc').textContent = 'Check deployment after receipt. The next transaction requires separate approval.';
    message('Transaction hash ' + hash);
  };
  if (navigator.locks) await navigator.locks.request(key(),submit);
  else await submit();
});
function download(name,data) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([JSON.stringify(data,null,2)+'\n'],{type:'application/json'}));
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href),3000);
}
$('backup').onclick = () => download('eavefi-' + net.id + '-record.json',state);
$('download').onclick = () => download('verified-pins.json',preview.verified);
