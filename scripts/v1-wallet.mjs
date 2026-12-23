// Build unsigned requests for HyperEVM testnet only. This module never accepts a key,
// calls a signing method, submits to /exchange, or broadcasts a transaction.
import { parseArgs } from 'node:util';
import { compileWallet } from './compile.mjs';
import { loadImplementation } from './v1-implementation.mjs';
import { prepareRequest } from './v1-requests.mjs';

const help = `npm run --silent v1:wallet -- --artifacts
npm run --silent v1:wallet -- --probe --owner 0x…
npm run --silent v1:wallet -- --factory 0x… --owner 0x… [--current FILE] [--create | --deposit USDC | --withdraw USDC --source perps|spot | --receipt CORE_HASH | --ack ID]`;

export async function prepare(args, { rpc, artifacts, now = Date.now, info } = {}) {
  const flag = { type: 'boolean' }, input = { type: 'string' };
  const { values: v, tokens } = parseArgs({ args, tokens: true, options: {
    help: flag, artifacts: flag, probe: flag, create: flag, current: input, owner: input, factory: input,
    deposit: input, withdraw: input, source: input, ack: input, receipt: input,
  } });
  if (new Set(tokens.map(t => t.name)).size !== tokens.length) throw Error(help);
  if (v.help) return help;
  const modes = ['artifacts', 'probe', 'create', 'deposit', 'withdraw', 'ack', 'receipt'].filter(k => Object.hasOwn(v, k));
  const mode = modes[0] ?? 'status';
  if (modes.length > 1 || (mode === 'withdraw' ? !['spot', 'perps'].includes(v.source) : v.source !== undefined))
    throw Error(help);
  if (v.artifacts) {
    if (args.length !== 1) throw Error(help);
    return artifacts ?? compileWallet();
  }
  if (v.current !== undefined) v.current = loadImplementation(v.current);
  return prepareRequest(mode, v, { rpc, artifacts: artifacts ?? compileWallet, now, info, invalid: help });
}

if (import.meta.main) {
  try {
    const result = await prepare(process.argv.slice(2));
    console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2));
  } catch (e) {
    console.error(e.code?.startsWith('ERR_PARSE_ARGS') ? help : e.message);
    process.exitCode = 1;
  }
}
