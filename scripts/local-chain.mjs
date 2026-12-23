// MetaMask checks the signing domain against its selected chain. Expose only
// reads from a real, empty Anvil chain. This endpoint never signs or broadcasts.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const host = '127.0.0.1';
const idleMs = 8 * 60 * 1000;
const digest = '20a779ccbf38961cd59c710a41a40cdaae3104738fc58071fd9ad05b7ffe7412';
const reads = new Set([
  'web3_clientVersion', 'net_version', 'eth_chainId', 'eth_blockNumber', 'eth_accounts',
  'eth_getBlockByHash', 'eth_getBlockByNumber', 'eth_getBalance', 'eth_getCode',
  'eth_getTransactionCount', 'eth_getTransactionReceipt', 'eth_getTransactionByHash',
  'eth_syncing', 'eth_gasPrice', 'eth_maxPriorityFeePerGas', 'eth_feeHistory',
]);

function executable() {
  const bundled = new URL('./anvil.exe', import.meta.url);
  const installed = new URL('../node_modules/@foundry-rs/anvil-win32-amd64/bin/anvil.exe', import.meta.url);
  const file = existsSync(bundled) ? bundled : installed;
  if (!existsSync(file) || createHash('sha256').update(readFileSync(file)).digest('hex') !== digest)
    throw Error('Local Anvil binary unverified. Network switch stopped.');
  return fileURLToPath(file);
}

async function startAnvil(session) {
  const child = session.child = spawn(executable(), [
    '--host', host, '--port', '0', '--chain-id', '1337', '--accounts', '0',
    '--mnemonic-random', '12', '--no-cors', '--no-mining', '--disable-default-create2-deployer',
    '--color', 'never', '--threads', '1',
  ], { windowsHide:true, stdio:['ignore','pipe','ignore'], env:{ SystemRoot:process.env.SystemRoot } });
  // Port 0 lets the OS reserve the private endpoint without a probe/bind race.
  const lines = createInterface({input:child.stdout});
  await new Promise((resolve, reject) => {
    const failed = () => {
      clearTimeout(timeout);
      session.stop();
      reject(Error('Local chain failed to start. Do not sign.'));
    };
    const timeout = setTimeout(failed, 8000);
    child.once('error', failed);
    child.once('exit', failed);
    lines.on('line', line => {
      const match = /^Listening on 127\.0\.0\.1:(\d+)$/.exec(line);
      if (!match) return;
      clearTimeout(timeout);
      session.backend = 'http://' + host + ':' + match[1];
      lines.close();
      child.stdout.resume();
      resolve();
    });
  });
}

async function read(session, item) {
  const id = item?.id;
  if (item?.jsonrpc !== '2.0' || !(typeof id === 'string' || Number.isSafeInteger(id)) ||
      (item.params !== undefined && !Array.isArray(item.params)))
    return { jsonrpc:'2.0', id:null, error:{code:-32600, message:'Invalid request'} };
  if (!reads.has(item.method))
    return { jsonrpc:'2.0', id, error:{code:-32601, message:'Read-only local network'} };
  const res = await fetch(session.backend, {
    method:'POST', headers:{'Content-Type':'application/json'}, redirect:'error',
    signal:AbortSignal.timeout(3000),
    body:JSON.stringify({jsonrpc:'2.0', id, method:item.method, params:item.params ?? []}),
  });
  const reply = await res.json();
  if (!res.ok || reply.jsonrpc !== '2.0' || reply.id !== id || session.closed)
    throw Error('Local chain response unverified.');
  return reply;
}

function readOnlyEndpoint(session) {
  const server = createServer({requestTimeout:5000}, async (req,res) => {
    const { origin } = req.headers;
    res.setHeader('Cache-Control','no-store');
    if (req.socket.remoteAddress !== host || req.url !== '/' ||
        req.headers.host !== host + ':' + server.address()?.port ||
        (origin !== undefined && !/^(chrome-extension|moz-extension):\/\/[a-z0-9-]+$/i.test(origin)))
      return res.writeHead(403).end();
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin',origin);
      res.setHeader('Access-Control-Allow-Headers','Content-Type');
      res.setHeader('Access-Control-Allow-Methods','POST');
      if (req.method === 'OPTIONS') return res.writeHead(204).end();
    }
    if (req.method !== 'POST' || !/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? ''))
      return res.writeHead(403).end();
    if (!session.ready) return res.writeHead(503).end();
    try {
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 65536) return res.writeHead(413).end();
      }
      const input = JSON.parse(body);
      const batch = Array.isArray(input);
      if (batch && (!input.length || input.length > 32)) return res.writeHead(400).end();
      const result = batch ? await Promise.all(input.map(x => read(session,x))) : await read(session,input);
      res.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify(result));
    } catch { res.writeHead(400).end(); }
  });
  return server;
}

async function verify(session) {
  const get = async (method, params) => (await read(session,{jsonrpc:'2.0', id:1, method, params})).result;
  const [chainId, block, head, accounts, version] = await Promise.all([
    get('eth_chainId'), get('eth_getBlockByNumber',['0x0',false]), get('eth_blockNumber'),
    get('eth_accounts'), get('web3_clientVersion'),
  ]);
  const genesis = block?.hash;
  if (chainId !== '0x539' || head !== '0x0' || block?.number !== '0x0' ||
      !/^0x[0-9a-f]{64}$/.test(genesis) || (session.ready && session.genesis !== genesis) ||
      !Array.isArray(accounts) || accounts.length !== 0 || !/^anvil\//i.test(version))
    throw Error('Local chain verification failed. Do not sign.');
  session.genesis = genesis;
  session.ready = true;
  return {chainId,genesis,rpc:'http://' + host + ':' + session.server.address().port};
}

// No process starts until the deployment page explicitly requests the local chain.
// Only that same-origin request renews the lease, never wallet polling.
export function localChain({port=8545, lifetime=idleMs} = {}) {
  let current;
  const close = () => current?.stop();
  async function open() {
    if (!current) {
      const session = current = { ready:false, closed:false };
      const server = session.server = readOnlyEndpoint(session);
      session.stop = () => {
        if (session.closed) return;
        session.closed = true;
        if (current === session) current = undefined;
        clearTimeout(session.timer);
        process.off('exit', session.stop);
        server.close();
        server.closeAllConnections();
        if (session.child?.exitCode === null && !session.child.killed) session.child.kill();
      };
      process.once('exit', session.stop);
      session.start = (async () => {
        server.listen({port,host,exclusive:true});
        await once(server,'listening');
        if (session.closed) throw Error();
        await startAnvil(session);
      })();
    }
    const session = current;
    try {
      await session.start;
      const info = await verify(session);
      clearTimeout(session.timer);
      session.timer = setTimeout(session.stop, lifetime);
      return info;
    } catch (error) {
      session.stop();
      if (error.code === 'EADDRINUSE')
        throw Error('Local port 8545 busy. Network switch stopped without interrupting the existing process.');
      if (error.message?.startsWith('Local ')) throw error;
      throw Error('Local chain unavailable. Do not sign.');
    }
  }
  return {open,close};
}
