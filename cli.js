#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { ADDRESS, CHAINS } from './chains.js';
import { envio, httpClient, routescan } from './providers.js';
import { mapLimit, scanChain } from './scan.js';

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const { version } = readJson(new URL('./package.json', import.meta.url));
const chainNames = Object.keys(CHAINS);
const keylessChains = chainNames.filter((name) => CHAINS[name].routescan);

const help = `Usage: approval-scan <wallet-address> [options]

Find open ERC-20 and ERC-721 approvals at a finalized block. Read-only.

  -c, --chains <list>        Comma-separated chain names, or all
  -j, --json                 Print machine-readable results
      --drainers <file>      Add chain-specific drainer labels from a JSON file
      --no-verify            Skip Sourcify source lookups
      --fail-on-risk         Exit 3 if a complete scan has any risk flags
  -h, --help                 Show help
  -v, --version              Show version

Chains: ${chainNames.join(', ')}
Default: ${keylessChains.join(', ')} (no key); all with ENVIO_API_TOKEN.
Partial results or failed chains exit 2. No wallet connection or keys needed.`;

function parseChains(list, token) {
  if (list === undefined) return token ? chainNames : keylessChains;
  if (list.toLowerCase() === 'all') return chainNames;
  const names = list.split(',').map((name) => name.trim().toLowerCase());
  const invalid = names.find((name) => !Object.hasOwn(CHAINS, name));
  if (invalid !== undefined) throw new Error(invalid ? 'Unknown chain: ' + invalid : 'Empty chain name');
  return [...new Set(names)];
}

function drainerList(file) {
  const lists = [readJson(new URL('./drainers.json', import.meta.url)), ...(file ? [readJson(file)] : [])];
  const entries = new Map();
  for (const list of lists) {
    if (!Array.isArray(list)) throw new Error('Drainer list must be a JSON array');
    for (const entry of list) {
      if (!Number.isSafeInteger(entry?.chainId) || entry.chainId < 1 || !ADDRESS.test(entry?.spender) ||
          typeof entry.label !== 'string' || !entry.label.trim() ||
          typeof entry.source !== 'string' || !/^https?:\/\/\S+$/i.test(entry.source)) {
        throw new Error('Invalid drainer entry: expected chainId, spender, label, and source URL');
      }
      const spender = entry.spender.toLowerCase();
      entries.set(`${entry.chainId}:${spender}`, { label: entry.label, source: entry.source });
    }
  }
  return entries;
}

function printScan({ wallet, chains, summary }) {
  console.log(`Wallet: ${wallet}`);
  for (const chain of chains) {
    if (chain.status === 'failed') {
      console.log(`\n${chain.chain} — FAILED: ${chain.error}`);
      continue;
    }
    console.log(`\n${chain.chain} @ block ${chain.block.number} — ${chain.approvals.length} open${chain.status === 'partial' ? ' (PARTIAL)' : ''}`);
    for (const { kind, token, spender, allowance, tokenId, flags, drainer } of chain.approvals) {
      const scope = allowance !== undefined
        ? (flags.includes('unlimited') ? 'unlimited' : `allowance=${allowance} raw`)
        : tokenId !== undefined ? `tokenId=${tokenId}` : 'all token IDs';
      console.log(`  ${kind}  ${token} -> ${spender}  ${scope}${flags.length ? '  [' + flags.join(', ') + ']' : ''}`);
      if (drainer) console.log(`    ${drainer.label} — ${drainer.source}`);
    }
    for (const { kind, token, tokenId, spender, reason } of chain.unresolved) {
      console.log(`  unresolved  ${kind}  ${token}  ${tokenId ?? spender}: ${reason}`);
    }
  }
  console.log(`\n${summary.open} open, ${summary.flagged} flagged, ${summary.incompleteChains} incomplete chain(s)`);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      chains: { type: 'string', short: 'c' },
      json: { type: 'boolean', short: 'j' },
      drainers: { type: 'string' },
      'no-verify': { type: 'boolean' },
      'fail-on-risk': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });
  if (values.help) return console.log(help);
  if (values.version) return console.log(version);
  if (positionals.length !== 1 || !ADDRESS.test(positionals[0])) {
    throw new Error('Provide one 0x-prefixed wallet address (40 hex characters); see --help');
  }

  const wallet = positionals[0].toLowerCase();
  const token = process.env.ENVIO_API_TOKEN?.trim();
  const names = parseChains(values.chains, token);
  const drainers = drainerList(values.drainers);
  const http = httpClient();
  const chains = await mapLimit(names, 2, (name) => {
    const config = CHAINS[name];
    const override = process.env['APPROVAL_SCAN_RPC_' + config.env];
    const chain = override ? { ...config, rpc: [override] } : config;
    const history = token ? envio(http, chain.envio, token) :
      chain.routescan ? routescan(http, chain.id, { apiKey: process.env.ROUTESCAN_API_KEY?.trim() }) : null;
    return scanChain({ name, chain, history, http, owner: wallet, drainers, verify: !values['no-verify'] });
  });
  const summary = {
    open: chains.reduce((sum, chain) => sum + chain.approvals.length, 0),
    flagged: chains.reduce((sum, chain) => sum + chain.approvals.filter(({ flags }) => flags.length > 0).length, 0),
    incompleteChains: chains.filter(({ status }) => status !== 'complete').length,
  };
  const results = { schemaVersion: 1, wallet, chains, summary };
  if (values.json) console.log(JSON.stringify(results, null, 2));
  else printScan(results);
  if (summary.incompleteChains) process.exitCode = 2;
  else if (values['fail-on-risk'] && summary.flagged) process.exitCode = 3;
}

main().catch((error) => {
  console.error('approval-scan: ' + error.message);
  process.exitCode = 1;
});
