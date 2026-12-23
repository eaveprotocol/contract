// A release build selects its network before bundling. No URL, wallet or
// environment variable can switch a running client to another chain.
export const chain=typeof __V1_RELEASE_CHAIN__==='undefined'?998:__V1_RELEASE_CHAIN__;
if (chain!==998 && chain!==999) throw Error('Unsupported HyperEVM chain');
export const chainHex=chain===999?'0x3e7':'0x3e6';
export const net=chain===999?'mainnet':'testnet';
export const perp=chain===999?159:135;
export const usdc=chain===999?'0xb88339CB7199b77E23DB6E890353E22632Ba630f':'0x2B3370eE501B4a559b57D449569354196457D8Ab';
export const infoURL=chain===999?'https://api.hyperliquid.xyz/info':'https://api.hyperliquid-testnet.xyz/info';
