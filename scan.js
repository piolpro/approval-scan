import { ADDRESS, APPROVAL, APPROVAL_FOR_ALL, WORD, ZERO, addressWord, wordAddress } from './chains.js';
import { connectRpc, sourcify } from './providers.js';

const MAX_UINT256 = (1n << 256n) - 1n;
const readUint = (value) => WORD.test(value) ? BigInt(value) : null;
const readBool = (value) => {
  const n = readUint(value);
  return n === 0n ? false : n === 1n ? true : null;
};

export function candidate(log) {
  if (!ADDRESS.test(log.address) || !Array.isArray(log.topics)) return null;
  const token = log.address.toLowerCase();
  const [signature, , spenderWord, tokenId] = log.topics.map((topic) => typeof topic === 'string' ? topic.toLowerCase() : '');
  const spender = wordAddress(spenderWord);
  if (!spender || spender === ZERO) return null;
  if (signature === APPROVAL && log.topics.length === 3 && readUint(log.data) > 0n) {
    return { kind: 'erc20', token, spender };
  }
  if (signature === APPROVAL && log.topics.length === 4 && log.data === '0x' && WORD.test(tokenId)) {
    return { kind: 'erc721-token', token, tokenId: BigInt(tokenId).toString() };
  }
  if (signature === APPROVAL_FOR_ALL && log.topics.length === 3 && readBool(log.data) === true) {
    return { kind: 'erc721-operator', token, spender };
  }
  return null;
}

const candidateKey = ({ kind, token, tokenId, spender }) => [kind, token, tokenId ?? spender].join(':');
const ethCall = (token, data, tag) => ['eth_call', [{ to: token, data: '0x' + data }, tag]];
const getCode = (address, tag) => ['eth_getCode', [address, tag]];
const idWord = (id) => BigInt(id).toString(16).padStart(64, '0');
const interfaceWord = (id) => id.padEnd(64, '0');

export async function mapLimit(items, limit, mapper) {
  let next = 0;
  const results = new Array(items.length);
  await Promise.all(Array.from({ length: Math.min(items.length, limit) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await mapper(items[index], index);
    }
  }));
  return results;
}

async function batched(rpc, calls) {
  const batches = [];
  for (let i = 0; i < calls.length; i += 20) batches.push(calls.slice(i, i + 20));
  return (await mapLimit(batches, 2, async (batch) => {
    try {
      return await rpc.batch(batch);
    } catch (error) {
      return batch.map(() => ({ error: error.message }));
    }
  })).flat();
}

export async function resolveApprovals(rpc, tag, owner, items) {
  const calls = [];
  const interfaces = new Map();
  const ownerWord = addressWord(owner);
  const state = items.map((item) => {
    const { kind, token, spender, tokenId } = item;
    const main = calls.length;
    if (kind === 'erc20') calls.push(ethCall(token, 'dd62ed3e' + ownerWord + addressWord(spender), tag));
    if (kind === 'erc721-token') {
      calls.push(ethCall(token, '6352211e' + idWord(tokenId), tag));
      calls.push(ethCall(token, '081812fc' + idWord(tokenId), tag));
    }
    if (kind === 'erc721-operator') {
      calls.push(ethCall(token, 'e985e9c5' + ownerWord + addressWord(spender), tag));
      if (!interfaces.has(token)) {
        interfaces.set(token, calls.length);
        calls.push(ethCall(token, '01ffc9a7' + interfaceWord('80ac58cd'), tag));
        calls.push(ethCall(token, '01ffc9a7' + interfaceWord('d9b67a26'), tag));
      }
    }
    return { item, main };
  });

  const results = await batched(rpc, calls);
  const approvals = [];
  const unresolved = [];
  for (const { item, main } of state) {
    const first = results[main];
    let reason = first.error;
    if (item.kind === 'erc20') {
      const allowance = readUint(first.value);
      if (allowance === 0n) continue;
      if (allowance !== null) {
        approvals.push({ ...item, allowance: allowance.toString(), unlimited: allowance === MAX_UINT256 });
        continue;
      }
      reason ??= 'invalid allowance response';
    } else if (item.kind === 'erc721-token') {
      const currentOwner = wordAddress(first.value);
      if (currentOwner && currentOwner !== owner) continue;
      const approval = results[main + 1];
      const spender = wordAddress(approval.value);
      if (first.revert && (approval.revert || spender === ZERO)) continue;
      if (currentOwner && spender === ZERO) continue;
      if (currentOwner && spender) {
        approvals.push({ ...item, spender, unlimited: false });
        continue;
      }
      reason ??= currentOwner ? (approval.error ?? 'invalid getApproved response') : 'invalid ownerOf response';
    } else {
      const [erc721, erc1155] = results.slice(interfaces.get(item.token), interfaces.get(item.token) + 2)
        .map(({ value }) => readBool(value));
      if (erc1155 === true && erc721 === false) continue;
      const approved = readBool(first.value);
      if (approved === false) continue;
      if (approved === true && erc721 === true && erc1155 === false) {
        approvals.push({ ...item, unlimited: true });
        continue;
      }
      reason ??= approved === true ? 'could not identify operator approval as ERC-721 or ERC-1155' : 'invalid isApprovedForAll response';
    }
    unresolved.push({ ...item, reason });
  }

  const tokens = [...new Set(unresolved.map(({ token }) => token))];
  const codes = await batched(rpc, tokens.map((token) => getCode(token, tag)));
  const absent = new Set(tokens.filter((_, i) => codes[i].value === '0x'));
  return { approvals, unresolved: unresolved.filter(({ token }) => !absent.has(token)) };
}

export async function assessRisk(http, rpc, chainId, tag, approvals, drainers, verify) {
  const spenders = [...new Set(approvals.map(({ spender }) => spender))];
  const codes = await batched(rpc, spenders.map((spender) => getCode(spender, tag)));
  const info = await mapLimit(spenders, 4, async (spender, index) => {
    const code = codes[index].value;
    if (code === '0x') return { kind: 'no-code', verification: 'not-applicable' };
    if (/^0xef0100[0-9a-f]{40}$/i.test(code)) return { kind: 'delegated', verification: 'unknown' };
    if (!/^0x(?:[0-9a-f]{2})+$/i.test(code)) return { kind: 'unknown', verification: 'unknown' };
    return { kind: 'contract', verification: verify ? await sourcify(http, chainId, spender) : 'skipped' };
  });
  const bySpender = new Map(spenders.map((spender, index) => [spender, info[index]]));

  return approvals.map(({ unlimited, ...approval }) => {
    const spenderInfo = bySpender.get(approval.spender);
    const drainer = drainers.get(`${chainId}:${approval.spender}`);
    const flags = [
      drainer && 'known-drainer',
      unlimited && 'unlimited',
      spenderInfo.kind === 'no-code' && 'no-code-spender',
      spenderInfo.kind === 'delegated' && 'delegated-spender',
      spenderInfo.verification === 'not-found' && 'unverified-spender',
      spenderInfo.verification === 'unknown' && 'verification-unknown',
    ].filter(Boolean);
    return { ...approval, flags, spenderInfo, ...(drainer && { drainer }) };
  }).sort((a, b) => Number(b.flags.includes('known-drainer')) - Number(a.flags.includes('known-drainer')) ||
    b.flags.length - a.flags.length || candidateKey(a).localeCompare(candidateKey(b)));
}

export async function scanChain({ name, chain, history, http, owner, drainers, verify }) {
  const base = { chain: name, chainId: chain.id, history: history?.name, approvals: [], unresolved: [] };
  try {
    if (!history) throw new Error('This chain needs ENVIO_API_TOKEN for indexed history');
    const { rpc, tag, number, hash } = await connectRpc(http, chain, await history.head());
    const candidates = new Map();
    for await (const log of history.logs(owner, number)) {
      const item = candidate(log);
      if (item) candidates.set(candidateKey(item), item);
    }
    const state = await resolveApprovals(rpc, tag, owner, [...candidates.values()]);
    return { ...base, block: { number, hash }, status: state.unresolved.length ? 'partial' : 'complete',
      approvals: await assessRisk(http, rpc, chain.id, tag, state.approvals, drainers, verify),
      unresolved: state.unresolved };
  } catch (error) {
    return { ...base, status: 'failed', error: error.message };
  }
}
