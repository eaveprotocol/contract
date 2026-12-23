import {net,chainHex} from './v1-network.mjs';
import { config } from '../lib/config.mjs';
import { limitedJSON } from '../lib/limits.mjs';
import { fresh } from '../lib/network.mjs';

const network = config({ NODE_ENV: 'production', EAVE_NETWORK:net });
const limited = r => r?.error?.code===-32005 || r?.error?.message==='rate limited';
const quotaError = () => Object.assign(Error('RPC limit reached. Retry later.'),{code:'RPC_LIMIT'});

// A load-balanced RPC can serve a fresh head before all readers have that
// block. Retry once at the identical height, never at a different snapshot.
const behind = r => r?.error?.code===-32603 && /^invalid block height: [0-9]+$/i.test(r.error.message);
async function readRpc(request) {
  const body=JSON.stringify(request);
  for(let attempt=0; ;attempt++) {
    const response=await fetch(network.rpc,{
      method:'POST', headers:{'content-type':'application/json'}, body,
      redirect:'error', credentials:'omit', signal:AbortSignal.timeout(8000),
    });
    if(response.status===429) {
      await response.body?.cancel();
      throw quotaError();
    }
    const data=await limitedJSON(response);
    if(attempt || ![data].flat().some(behind)) return data;
    await new Promise(resolve=>setTimeout(resolve,400));
  }
}
export async function testnetRpc(method, params) {
  if (!['eth_call','eth_getCode','eth_getStorageAt','eth_chainId','eth_getBlockByNumber',
    'eth_bigBlockGasPrice','eth_usingBigBlocks','eth_estimateGas','eth_gasPrice',
    'eth_blockNumber','eth_getTransactionReceipt','eth_getBalance','eth_getLogs','eth_getTransactionByHash'].includes(method))
    throw Error('Unsupported query.');
  const reply=await readRpc({jsonrpc:'2.0',id:1,method,params});
  if (limited(reply)) throw quotaError();
  if (reply.id !== 1 || reply.jsonrpc !== '2.0' || reply.error || reply.result == null)
    throw Error('Network query or simulation failed. Check activation, available balance and request ID.');
  return reply.result;
}

// All account reads and simulations in a request share one recent testnet block.
export async function snapshot(from, { rpc = testnetRpc, now = Date.now } = {}) {
  if ((await rpc('eth_chainId', [])) !== chainHex) throw Error(net==='mainnet'?'HyperEVM mainnet 999 only.':'HyperEVM testnet 998 only.');
  const head = await rpc('eth_getBlockByNumber', ['latest', false]);
  if (![head.number, head.timestamp].every(q => typeof q === 'string' && /^0x[1-9a-f][0-9a-f]*$/i.test(q) && Number.isSafeInteger(Number(q))))
    throw Error('Check block number and time.');
  const checkFresh = () => fresh(Number(head.timestamp) * 1000, now(), network.maxAge);
  checkFresh();
  const call = tx => rpc('eth_call', [tx, head.number]);
  const code = to => rpc('eth_getCode', [to, head.number]);
  async function read(to, iface, method, params = []) {
    const output = await call({ from, to, data: iface.encodeFunctionData(method, params) });
    // Decode and re-encode to reject extra words and noncanonical values. Don't print raw RPC data.
    try {
      const decoded = iface.decodeFunctionResult(method, output);
      if (iface.encodeFunctionResult(method, decoded) === output.toLowerCase()) return decoded;
    } catch {
      // Use the same error for malformed and noncanonical results.
    }
    throw Error('Invalid V1 query result.');
  }
  const storage = (to, slot) => rpc('eth_getStorageAt', [to, slot, head.number]);
  return { block: Number(head.number), time: Number(head.timestamp), call, code, storage, checkFresh, read };
}

// Bundle simultaneous reads for a portfolio. Each batch belongs to one snapshot.
// Order is not guaranteed by JSON-RPC, so require every response ID exactly once.
export function portfolioRpc() {
  let queue=[];
  async function flush() {
    const items=queue;
    queue=[];
    for (let i=0;i<items.length;i+=8) {
      const batch=items.slice(i,i+8);
      const requests=batch.map(({method,params},id)=>({jsonrpc:'2.0',method,params,id:id+1}));
      try {
        let data;
        for (let attempt=0;attempt<2;attempt++) {
          try {
            data=await readRpc(requests);
            if (!limited(data) && !(Array.isArray(data)&&data.some(limited))) break;
          } catch(error) {
            if(error.code!=='RPC_LIMIT') throw error;
          }
          if (attempt) throw quotaError();
          await new Promise(resolve=>setTimeout(resolve,1800));
        }
        if (!Array.isArray(data)||data.length!==batch.length) throw Error('Batch query failed');
        const byId=new Map(data.map(r=>[r.id,r]));
        batch.forEach(({resolve,reject},j)=>{
          const result=byId.get(j+1);
          if (result?.jsonrpc!=='2.0'||result.error||result.result==null)
            reject(Error('Network query failed. Retry later.'));
          else resolve(result.result);
        });
      } catch (error) {
        for (const item of items.slice(i)) item.reject(error);
        return;
      }
    }
  }
  return (method,params)=>new Promise((resolve,reject)=>{
    if (!['eth_call','eth_getCode','eth_chainId','eth_getBlockByNumber'].includes(method))
      return reject(Error('Unsupported query.'));
    if (!queue.length) queueMicrotask(flush);
    queue.push({method,params,resolve,reject});
  });
}
