// Provider preflight for a specific owner / factory / issuance number.
// Returns calldata only. The provider supplies its own scheduler and signer.
import {readFileSync} from 'node:fs';
import {getAddress} from 'ethers';
import {positions,preparePosition} from './v1-positions.mjs';

async function main(args) {
  if (args.length!==4 || !/^[1-9]\d*$/.test(args[2]))
    throw Error('node scripts/v1-exit.mjs FACTORY OWNER INDEX CALLER');
  const [factory,owner,index,caller] = args;
  const releases = JSON.parse(readFileSync(new URL('../dist/v1/hedges.json',import.meta.url)));
  const input = {releases,factory,owner,index:Number(index)};
  const page = await positions(input);
  const [w] = page.wallets;
  const status = {chainId:998,block:page.block,wallet:w.address,broadcast:false};
  if (!page.exits || !w.exit || w.exit.expiry<=page.time || !(w.short || w.long))
    return {...status,ready:false,reason:'No active exit'};
  const tx = await preparePosition(input,{
    method:'executeExit',wallet:w.address,revision:w.revision,closeCount:w.closeCount,caller:getAddress(caller),
  });
  return {...status,ready:true,revision:String(w.revision),transaction:tx};
}

try { console.log(JSON.stringify(await main(process.argv.slice(2)),null,2)); }
catch (error) { console.error(error.message); process.exitCode=1; }
