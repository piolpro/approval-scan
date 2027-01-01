import { APPROVAL, APPROVAL_FOR_ALL, WORD, addressWord, quantity } from './chains.js';

export class ServiceError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

const retryable = (status) => status === 408 || status === 429 || status >= 500;
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

export function httpClient({ fetcher = fetch, pause = delay } = {}) {
  return async (label, url, { body, headers, allow404 = false } = {}) => {
    for (let attempt = 0; ; attempt++) {
      let retryDelay = 0;
      try {
        const response = await fetcher(url, {
          headers: body ? { 'content-type': 'application/json', ...headers } : headers,
          body: body ? JSON.stringify(body) : undefined,
          method: body ? 'POST' : 'GET',
          redirect: 'error',
          signal: AbortSignal.timeout(25_000),
        });
        if (!response.ok && !(allow404 && response.status === 404)) {
          await response.body?.cancel();
          retryDelay = Math.min(15_000, (Number(response.headers.get('retry-after')) || 0) * 1000);
          throw new ServiceError(`${label}: HTTP ${response.status}`, response.status);
        }
        return { status: response.status, data: await response.json() };
      } catch (error) {
        if (attempt >= 3 || (error instanceof ServiceError && !retryable(error.status))) {
          throw error instanceof ServiceError ? error : new ServiceError(`${label}: request or response failed`);
        }
        await pause(Math.max(retryDelay, 500 * 2 ** attempt));
      }
    }
  };
}

function rpcEntry(reply, id) {
  if (reply?.id !== id || reply.jsonrpc !== '2.0') {
    return { error: 'invalid RPC response' };
  }
  if (reply.error) {
    const revert = reply.error.code === 3 || /\bexecution reverted\b/i.test(reply.error.message);
    return { error: revert ? 'execution reverted' : 'RPC rejected state request', revert };
  }
  return 'result' in reply ? { value: reply.result } : { error: 'missing RPC result' };
}

export function rpcClient(http, url) {
  const call = async (method, params) => {
    const request = { jsonrpc: '2.0', id: 1, method, params };
    const { data } = await http('RPC', url, { body: request });
    const result = rpcEntry(data, request.id);
    if (result.error) throw new Error(`${method}: ${result.error}`);
    return result.value;
  };

  const batch = async (calls) => {
    if (!calls.length) return [];
    const requests = calls.map(([method, params], i) => ({ jsonrpc: '2.0', id: i + 1, method, params }));
    const { data } = await http('RPC batch', url, { body: requests });
    if (!Array.isArray(data)) throw new Error('RPC did not return a batch');
    const byId = new Map(data.map((reply) => [reply?.id, reply]));
    if (byId.size !== data.length) throw new Error('RPC returned duplicate batch IDs');
    return requests.map(({ id }) => rpcEntry(byId.get(id), id));
  };

  return { call, batch };
}

export function blockNumber(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^(?:0x[0-9a-f]+|[0-9]+)$/i.test(value))) {
    throw new Error('Invalid block number or log index');
  }
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('Invalid block number or log index');
  return n;
}

export async function connectRpc(http, chain, indexedHead) {
  let reason;
  for (const [i, url] of chain.rpc.entries()) {
    try {
      const rpc = rpcClient(http, url);
      if (blockNumber(await rpc.call('eth_chainId', [])) !== chain.id) throw new Error('RPC chain ID mismatch');
      const finalized = await rpc.call('eth_getBlockByNumber', ['finalized', false]);
      const finalizedNumber = blockNumber(finalized?.number);
      if (!WORD.test(finalized?.hash)) throw new Error('Invalid finalized block hash');
      const number = Math.min(finalizedNumber, indexedHead.number);
      const tag = quantity(number);
      const block = number === finalizedNumber ? finalized : await rpc.call('eth_getBlockByNumber', [tag, false]);
      if (blockNumber(block?.number) !== number || !WORD.test(block?.hash)) throw new Error('Invalid snapshot block');
      if (indexedHead.hash && indexedHead.number === number && indexedHead.hash.toLowerCase() !== block.hash.toLowerCase()) {
        throw new Error('Indexer and RPC disagree about the snapshot block hash');
      }
      const [archiveProbe] = await rpc.batch([['eth_getCode', ['0x' + '0'.repeat(40), tag]]]);
      if (!/^0x(?:[0-9a-f]{2})*$/i.test(archiveProbe?.value)) throw new Error('RPC does not serve state at the snapshot');
      const hash = block.hash.toLowerCase();
      const alternatives = chain.rpc.slice(i + 1).map((alternate) => {
        let ready;
        return () => ready ??= (async () => {
          const next = rpcClient(http, alternate);
          if (blockNumber(await next.call('eth_chainId', [])) !== chain.id) throw new Error('RPC chain ID mismatch');
          const alternateBlock = await next.call('eth_getBlockByNumber', [tag, false]);
          if (alternateBlock?.hash?.toLowerCase() !== hash || blockNumber(alternateBlock.number) !== number) {
            throw new Error('Fallback RPC disagrees about the snapshot block');
          }
          return next;
        })();
      });
      return { number, hash, tag, rpc: { async batch(calls) {
        const output = new Array(calls.length);
        for (const client of [async () => rpc, ...alternatives]) {
          const pending = calls.map((_, index) => index).filter((index) => !output[index] || (output[index].error && !output[index].revert));
          if (!pending.length) break;
          try {
            const replies = await (await client()).batch(pending.map((index) => calls[index]));
            for (const [position, index] of pending.entries()) output[index] = replies[position];
          } catch (error) {
            for (const index of pending) output[index] ??= { error: error.message };
          }
        }
        return output;
      } } };
    } catch (error) {
      reason = error.message;
    }
  }
  throw new Error(reason ?? 'No RPC endpoint configured');
}

const routeRoot = (chainId) => `https://api.routescan.io/v2/network/mainnet/evm/${chainId}`;
const routeParams = (owner, topic, from, to, page, offset) => new URLSearchParams({
  module: 'logs', action: 'getLogs', fromBlock: from, toBlock: to,
  topic0: topic, topic1: '0x' + addressWord(owner), topic0_1_opr: 'and', page, offset,
});

export function routescan(http, chainId, { pageSize = 100, pageCap = 100, apiKey } = {}) {
  const root = routeRoot(chainId);
  const headers = apiKey ? { apikey: apiKey } : undefined;

  async function head() {
    const { data } = await http('Routescan head', root + '/blocks?limit=1&sort=desc', { headers });
    const block = data?.items?.[0];
    if (!WORD.test(block?.id) || Number(block.chainId) !== chainId) throw new Error('Invalid Routescan head');
    return { number: blockNumber(block.number), hash: block.id };
  }

  async function* logsFor(owner, topic, from, to) {
    let previousBlock = -1;
    let previousIndex = -1;
    for (let page = 1; page <= pageCap; page++) {
      const params = routeParams(owner, topic, from, to, page, pageSize);
      let data;
      for (let attempt = 0; ; attempt++) {
        ({ data } = await http('Routescan logs', `${root}/etherscan/api?${params}`, { headers }));
        if (data?.status !== '0' || !/rate limit|too many requests|throttl/i.test([data.message, data.result].join(' '))) break;
        if (attempt >= 3) throw new Error('Routescan log rate limit reached');
        await delay(750 * 2 ** attempt);
      }
      if (data?.status === '0' && /timeout|narrower block range/i.test([data.message, data.result].join(' '))) {
        const resume = Math.max(from, previousBlock);
        if (resume >= to) throw new Error('Routescan timed out at a single block');
        const middle = Math.floor((resume + to) / 2);
        yield* logsFor(owner, topic, resume, middle);
        yield* logsFor(owner, topic, middle + 1, to);
        return;
      }
      const logs = data?.result;
      const empty = Array.isArray(logs) && !logs.length && /^no (?:records|logs) found$/i.test(data?.message);
      if (!Array.isArray(logs) || (data.status !== '1' && !empty) || logs.length > pageSize) {
        throw new Error('Routescan rejected the log query or returned an invalid page');
      }
      for (const log of logs) {
        const block = blockNumber(log?.blockNumber);
        const index = log?.logIndex === '0x' ? 0 : blockNumber(log?.logIndex);
        if (block < from || block > to || block < previousBlock || (block === previousBlock && index <= previousIndex)) {
          throw new Error('Routescan returned overlapping or unordered log pages');
        }
        if (log.topics?.[0]?.toLowerCase() !== topic || log.topics?.[1]?.toLowerCase() !== '0x' + addressWord(owner)) {
          throw new Error('Routescan returned logs outside the requested topic filter');
        }
        previousBlock = block;
        previousIndex = index;
        yield log;
      }
      if (logs.length < pageSize) return;
    }
    if (previousBlock <= from) throw new Error('Routescan page limit reached within a single block');
    yield* logsFor(owner, topic, previousBlock, to);
  }

  return { name: 'routescan', head, async *logs(owner, to) {
    for (const topic of [APPROVAL, APPROVAL_FOR_ALL]) yield* logsFor(owner, topic, 0, to);
  } };
}

export function envio(http, subdomain, token) {
  const root = `https://${subdomain}.hypersync.xyz`;
  return { name: 'envio', async head() {
    const { data } = await http('Envio head', root + '/height');
    return { number: blockNumber(data?.height) };
  }, async *logs(owner, to) {
    const filters = [[APPROVAL, APPROVAL_FOR_ALL], ['0x' + addressWord(owner)]];
    for (let from = 0; from <= to;) {
      const { data } = await http('Envio logs', root + '/query', {
        headers: { authorization: 'Bearer ' + token },
        body: {
          from_block: from, to_block: to + 1, logs: [{ topics: filters }],
          field_selection: { log: ['address', 'data', 'topic0', 'topic1', 'topic2', 'topic3', 'block_number'] },
        },
      });
      const next = blockNumber(data?.next_block);
      if (next <= from || next > to + 1 || !Array.isArray(data?.data)) {
        throw new Error('Envio did not advance through the requested range');
      }
      for (const chunk of data.data) {
        if (!chunk || (chunk.logs !== undefined && !Array.isArray(chunk.logs))) throw new Error('Invalid Envio log chunk');
        for (const log of chunk.logs ?? []) {
          const block = blockNumber(log?.block_number);
          if (block < from || block >= next || !filters[0].includes(log.topic0?.toLowerCase()) ||
              log.topic1?.toLowerCase() !== filters[1][0]) throw new Error('Envio returned logs outside the requested filter');
          yield { ...log, topics: [log.topic0, log.topic1, log.topic2, ...(log.topic3 ? [log.topic3] : [])] };
        }
      }
      from = next;
    }
  } };
}

export async function sourcify(http, chainId, spender) {
  try {
    const { status, data } = await http('Sourcify', `https://sourcify.dev/server/v2/contract/${chainId}/${spender}`, { allow404: true });
    if (String(data?.chainId) !== String(chainId) || data?.address?.toLowerCase() !== spender) return 'unknown';
    if (status === 404 && data?.match === null) return 'not-found';
    if (status === 200 && ['match', 'exact_match'].includes(data?.runtimeMatch)) return 'verified';
    if (data?.runtimeMatch === null && status === 200) return 'not-found';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}
