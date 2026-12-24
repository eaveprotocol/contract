import { strict as assert } from 'node:assert';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { getAddress } from 'ethers';
import { localChain } from '../local-chain.mjs';
import { network } from './network.mjs';

function buildWallet(net) {
  const { buildSync } = createRequire(import.meta.url)('esbuild');
  return buildSync({
    entryPoints: [fileURLToPath(new URL('./wallet.js', import.meta.url))],
    define: { __EAVE_TARGET__: JSON.stringify(net) },
    bundle:true, write:false, platform:'browser', target:'es2022', format:'esm', charset:'utf8',
  }).outputFiles[0].contents;
}

export function deploymentServer(id, rpc, review, walletCode, devnet = localChain(), account = false) {
  if (account) assert.equal(id, 998);
  const net = account ? { ...network(id), account: true } : network(id);
  walletCode ??= buildWallet(net);
  const files = new Map([['/', ['index.html','text/html']],
    ['/style.css', ['style.css','text/css']]]);
  const server = createServer(async (req, res) => {
    const host = '127.0.0.1:' + server.address().port;
    const origin = 'http://' + host;
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self' " + net.exchange + "; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy','same-origin');
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin))
      return res.writeHead(403).end();
    try {
      if (req.method === 'GET' && req.url === '/wallet.js')
        return res.writeHead(200, { 'Content-Type':'text/javascript; charset=utf-8' }).end(walletCode);
      if (req.method === 'GET' && files.has(req.url)) {
        const [file, type] = files.get(req.url);
        let data = readFileSync(new URL('./' + file, import.meta.url), 'utf8');
        if (file === 'index.html') data = data.replaceAll('{{chain}}', String(id))
          .replaceAll('{{network}}', net.label).replaceAll('{{source}}', net.source);
        if (account && file === 'index.html') data = data.replaceAll('V1', 'Strategy Account')
          .replace('Deploy unified factory', 'Deploy strategy account factory')
          .replace('EavefiStrategyFactory', 'AccountFactory').replace('UnifiedSpot', 'AccountSpot')
          .replace('UnifiedMargin', 'AccountMargin');
        return res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' }).end(data);
      }
      if (!['/review','/block-mode','/local-chain'].includes(req.url) || req.method !== 'POST' || req.headers.origin !== origin ||
          req.headers['content-type'] !== 'application/json') return res.writeHead(403).end();
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        assert(body.length <= 1024);
      }
      const input = JSON.parse(body);
      if (req.url === '/local-chain') {
        assert.deepEqual(input, {});
        const info = await devnet.open();
        return res.writeHead(200, { 'Content-Type':'application/json' }).end(JSON.stringify(info));
      }
      if (req.url === '/block-mode') {
        assert.deepEqual(Object.keys(input), ['deployer']);
        assert.equal(await rpc('eth_chainId', []), net.hex);
        const enabled = await rpc('eth_usingBigBlocks', [getAddress(input.deployer)]);
        assert.equal(typeof enabled, 'boolean');
        return res.writeHead(200, { 'Content-Type':'application/json' }).end(JSON.stringify({enabled}));
      }
      const reviewResult = await review(rpc, input);
      res.writeHead(200, { 'Content-Type':'application/json' }).end(JSON.stringify(reviewResult));
    } catch (error) {
      const reason = error.message.split('\n')[0];
      const tips = new Map([
        ['Inactive Core account','Activate wallet on HyperCore first.'],
        ['No deployment gas funds','No HYPE for gas in HyperEVM wallet.'],
        ['Deployer nonce changed','Nonce changed. Check wallet history and prior deployments.'],
        ['Expected a direct EOA deployer','Connect an EOA without code.'],
        ['Unsafe or testnet deployer','Reserved and prior testnet accounts are unsupported.'],
        ['fetch failed','Cannot reach HyperEVM RPC. Check network.'],
      ]);
      const message = tips.get(reason) ?? (error.generatedMessage ?
        'Unexpected deployment. Check address and network.' : reason);
      res.writeHead(400, { 'Content-Type':'application/json' }).end(JSON.stringify({ error: message.slice(0,240) }));
    }
  });
  server.once('close', devnet.close);
  return server;
}
