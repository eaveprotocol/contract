import { assets, leverageLimit } from './blocks.mjs';

const networks = {
  mainnet: {
    chainId: 999,
    elysiumId: 99901,
    info: 'https://api.hyperliquid.xyz/info',
    rpc: 'https://rpc.hyperliquid.xyz/evm',
  },
  testnet: {
    chainId: 998,
    elysiumId: 99801,
    info: 'https://api.hyperliquid-testnet.xyz/info',
    rpc: 'https://rpc.hyperliquid-testnet.xyz/evm',
  },
};
// Accept retired storage settings in older .env files without using them.
const allowed = new Set(
  'NETWORK ASSETS POLL_MS TIMEOUT_MS MAX_AGE_MS DATA_DIR MAX_WATCHES RETENTION_DAYS ORIGIN HYPEREVM_RPC ELYSIUM_RPC EXECUTION'
    .split(' ')
    .map((k) => 'EAVE_' + k),
);
function check(ok, key) {
  if (!ok) throw Error('Check environment variable · ' + key);
}
export function config(env = process.env) {
  for (const key of Object.keys(env)) if (key.startsWith('EAVE_')) check(allowed.has(key), key);
  const mode = env.NODE_ENV ?? 'production';
  check(['test', 'development', 'production'].includes(mode), 'NODE_ENV');
  const network = env.EAVE_NETWORK ?? (mode === 'production' ? 'mainnet' : 'testnet');
  check(Object.hasOwn(networks, network) && (mode !== 'test' || network === 'testnet'), 'EAVE_NETWORK');
  check((env.EAVE_EXECUTION ?? 'disabled') === 'disabled', 'EAVE_EXECUTION (disabled only)');
  const int = (key, d, min, max) => {
    const val = env[key] ?? String(d);
    check(/^[1-9]\d*$/.test(val) && Number.isSafeInteger(+val) && +val >= min && +val <= max, key);
    return +val;
  };
  const host = env.HOST ?? '127.0.0.1',
    port = int('PORT', 4173, 1, 65535);
  check(['127.0.0.1', '0.0.0.0'].includes(host), 'HOST');
  const origin = env.EAVE_ORIGIN ?? 'http://127.0.0.1:' + port;
  let u;
  try {
    u = new URL(origin);
  } catch {
    check(false, 'EAVE_ORIGIN');
  }
  check(
    u.origin === origin &&
      (u.protocol === 'https:' ||
        (host === '127.0.0.1' &&
          u.protocol === 'http:' &&
          ['localhost', '127.0.0.1'].includes(u.hostname) &&
          Number(u.port || 80) === port)),
    'EAVE_ORIGIN',
  );
  check(!(env.EAVE_HYPEREVM_RPC && env.EAVE_ELYSIUM_RPC), 'EAVE_HYPEREVM_RPC, EAVE_ELYSIUM_RPC');
  const { info, chainId: hyperEvmId, elysiumId, rpc: defaultRpc } = networks[network];
  const legacy = Boolean(env.EAVE_ELYSIUM_RPC);
  const chainName = legacy ? 'Elysium' : 'HyperEVM';
  const chainId = legacy ? elysiumId : hyperEvmId;
  const rpcKey = legacy ? 'EAVE_ELYSIUM_RPC' : 'EAVE_HYPEREVM_RPC';
  const rpc = env[rpcKey] || defaultRpc;
  try {
    u = new URL(rpc);
  } catch {
    check(false, rpcKey);
  }
  check(
    u.protocol === 'https:' && !u.username && !u.password && !u.hash && rpc.trim() === rpc,
    rpcKey,
  );
  const symbols = (env.EAVE_ASSETS ?? assets.join(',')).split(',').map((x) => x.trim());
  check(
    symbols.length > 0 &&
      new Set(symbols).size === symbols.length &&
      symbols.every((x) => assets.includes(x)),
    'EAVE_ASSETS',
  );
  const pollMs = int('EAVE_POLL_MS', 5000, 3000, 30000),
    timeout = int('EAVE_TIMEOUT_MS', 4000, 500, 10000),
    maxAge = int('EAVE_MAX_AGE_MS', 12000, 3000, 60000);
  check(maxAge >= pollMs + timeout, 'EAVE_MAX_AGE_MS');
  return Object.freeze({
    network,
    host,
    port,
    origin,
    chainId,
    chainName,
    info,
    rpc,
    symbols: Object.freeze(symbols),
    maxLeverage: Object.freeze(Object.fromEntries(symbols.map(s => [s, leverageLimit(s, { network })]))),
    pollMs,
    timeout,
    maxAge,
  });
}
export function publicConfig({ decimals, maxLeverage, network, chainId, chainName, symbols, pollMs, maxAge }) {
  return { ...(decimals ? { decimals } : {}), maxLeverage, network, chainId, chainName, symbols, pollMs, maxAge, execution: false };
}
