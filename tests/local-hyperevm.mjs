import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

export async function localChain(t, chainId = 999) {
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  const arch = process.arch === 'x64' ? 'amd64' : process.arch;
  const bin = 'node_modules/@foundry-rs/anvil-' + process.platform + '-' + arch +
    '/bin/anvil' + (process.platform === 'win32' ? '.exe' : '');
  const anvil = spawn(bin, [
    '--host', '127.0.0.1', '--port', String(port), '--chain-id', String(chainId), '--hardfork', 'cancun',
    '--mnemonic-random', '12', '--silent',
  ], { windowsHide: true, stdio: 'ignore' });
  t.after(() => anvil.kill());
  await once(anvil, 'spawn');
  const url = 'http://127.0.0.1:' + port;
  let nextId = 0;
  async function local(method, params = []) {
    const id = ++nextId;
    const response = await fetch(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    assert(response.ok);
    const reply = await response.json();
    assert.equal(reply.id, id);
    if (reply.error) throw Error(method + ' failed: ' + reply.error.message);
    return reply.result;
  }
  for (let attempt = 0; attempt < 150; attempt++) {
    if (anvil.exitCode !== null) throw Error('Local Anvil stopped during startup');
    if (await local('web3_clientVersion').catch(() => null)) break;
    await delay(30);
  }
  assert.match(await local('web3_clientVersion'), /anvil/i);
  assert.equal(await local('eth_chainId'), '0x' + chainId.toString(16));
  return local;
}
