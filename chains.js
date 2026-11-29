export const CHAINS = {
  ethereum: { id: 1, env: 'ETHEREUM', envio: 'eth', routescan: true,
    rpc: ['https://ethereum-rpc.publicnode.com', 'https://mainnet.gateway.tenderly.co', 'https://rpc.flashbots.net'] },
  arbitrum: { id: 42161, env: 'ARBITRUM', envio: 'arbitrum',
    rpc: ['https://arbitrum.gateway.tenderly.co', 'https://arbitrum-one-rpc.publicnode.com'] },
  base: { id: 8453, env: 'BASE', envio: 'base',
    rpc: ['https://base.gateway.tenderly.co', 'https://base-rpc.publicnode.com'] },
  optimism: { id: 10, env: 'OPTIMISM', envio: 'optimism',
    rpc: ['https://optimism.gateway.tenderly.co', 'https://optimism-rpc.publicnode.com'] },
  polygon: { id: 137, env: 'POLYGON', envio: 'polygon',
    rpc: ['https://polygon.gateway.tenderly.co', 'https://polygon-bor-rpc.publicnode.com'] },
  bsc: { id: 56, env: 'BSC', envio: 'bsc',
    rpc: ['https://bsc-rpc.publicnode.com', 'https://bsc-dataseed.bnbchain.org'] },
  avalanche: { id: 43114, env: 'AVALANCHE', envio: 'avalanche', routescan: true,
    rpc: ['https://api.avax.network/ext/bc/C/rpc', 'https://avalanche.gateway.tenderly.co', 'https://avalanche-c-chain-rpc.publicnode.com'] },
  mantle: { id: 5000, env: 'MANTLE', envio: 'mantle', routescan: true,
    rpc: ['https://rpc.mantle.xyz', 'https://mantle.gateway.tenderly.co'] },
};

export const APPROVAL = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925';
export const APPROVAL_FOR_ALL = '0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31';
export const ADDRESS = /^0x[0-9a-f]{40}$/i;
export const WORD = /^0x[0-9a-f]{64}$/i;
export const ZERO = '0x' + '0'.repeat(40);
export const addressWord = (address) => address.slice(2).toLowerCase().padStart(64, '0');
export const wordAddress = (word) => /^0x0{24}[0-9a-f]{40}$/i.test(word)
  ? '0x' + word.slice(-40).toLowerCase() : null;
export const quantity = (n) => '0x' + n.toString(16);
