import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { APPROVAL, APPROVAL_FOR_ALL, addressWord, ZERO } from './chains.js';
import { connectRpc, envio, httpClient, routescan, rpcClient, sourcify } from './providers.js';
import { assessRisk, candidate, resolveApprovals } from './scan.js';

const owner = '0x' + 'a'.repeat(40);
const spender = '0x' + 'b'.repeat(40);
const other = '0x' + 'c'.repeat(40);
const token = '0x' + 'd'.repeat(40);
const token2 = '0x' + 'e'.repeat(40);
const hash = '0x' + 'f'.repeat(64);
const word = (value) => '0x' + BigInt(value).toString(16).padStart(64, '0');
const addr = (value) => '0x' + addressWord(value);
const log = (signature, data, extra = []) => ({ address: token, topics: [signature, addr(owner), addr(spender), ...extra], data });
const max = (1n << 256n) - 1n;
const stubRpc = (fn) => ({
  batch: async (calls) => calls.map(([method, params]) => fn(method, params)),
});
const erc20 = { kind: 'erc20', token, spender };
const single = { kind: 'erc721-token', token, tokenId: '9007199254740993' };
const operator = { kind: 'erc721-operator', token, spender };
const collect = async (iterable) => {
  const output = [];
  for await (const item of iterable) output.push(item);
  return output;
};

test('decodes ERC-20, ERC-721 and operator logs without rounding token IDs', () => {
  assert.deepEqual(candidate(log(APPROVAL, word(max))), erc20);
  assert.deepEqual(candidate(log(APPROVAL, '0x', [word(9007199254740993n)])), single);
  assert.deepEqual(candidate(log(APPROVAL_FOR_ALL, word(1))), operator);
  assert.equal(candidate(log(APPROVAL, word(0))), null);
  assert.equal(candidate(log(APPROVAL_FOR_ALL, word(0))), null);
  assert.equal(candidate(log(APPROVAL, '0x')), null);
  assert.equal(candidate(log(APPROVAL_FOR_ALL, word(2))), null);
});

test('reads ERC-20 allowance at the fixed block, not from historical event values', async () => {
  const rpc = stubRpc((method, [{ to, data }, block]) => {
    assert.equal(method, 'eth_call');
    assert.equal(to, token);
    assert.equal(block, '0xdead');
    assert.equal(data, '0xdd62ed3e' + addressWord(owner) + addressWord(spender));
    return { value: word(15n) };
  });
  assert.deepEqual(await resolveApprovals(rpc, '0xdead', owner, [erc20]),
    { approvals: [{ ...erc20, allowance: '15', unlimited: false }], unresolved: [] });
  for (const [value, expected] of [[0n, []], [max, [{ ...erc20, allowance: max.toString(), unlimited: true }]]]) {
    const state = await resolveApprovals(stubRpc(() => ({ value: word(value) })), '0xdead', owner, [erc20]);
    assert.deepEqual(state.approvals, expected);
  }
});

test('token approval checks current NFT ownership and spender; transfers or burns clear it', async () => {
  const run = (ownerReply, approvalReply) => resolveApprovals(stubRpc((_, [{ data }]) => {
    assert.equal(data.slice(10), word(9007199254740993n).slice(2));
    return data.startsWith('0x6352211e') ? ownerReply : approvalReply;
  }), '0xdead', owner, [single]);
  assert.deepEqual((await run({ value: addr(owner) }, { value: addr(other) })).approvals,
    [{ ...single, spender: other, unlimited: false }]);
  assert.deepEqual(await run({ value: addr(other) }, { value: addr(spender) }), { approvals: [], unresolved: [] });
  assert.deepEqual(await run({ value: addr(owner) }, { value: addr(ZERO) }), { approvals: [], unresolved: [] });
  assert.deepEqual(await run({ error: 'execution reverted', revert: true }, { error: 'execution reverted', revert: true }),
    { approvals: [], unresolved: [] });
});

test('differentiates ERC-721 operator approval, revoked operator, ERC-1155 and unknown interface', async () => {
  const run = (approved, erc721, erc1155) => resolveApprovals(stubRpc((method, [params]) => {
    if (method === 'eth_getCode') return { value: '0x6080' };
    if (params.data.startsWith('0xe985e9c5')) return { value: approved };
    assert.equal(params.data.slice(0, 10), '0x01ffc9a7');
    return { value: params.data.slice(10, 18) === '80ac58cd' ? erc721 : erc1155 };
  }), '0xdead', owner, [operator]);
  assert.deepEqual((await run(word(1), word(1), word(0))).approvals, [{ ...operator, unlimited: true }]);
  assert.deepEqual(await run(word(0), word(1), word(0)), { approvals: [], unresolved: [] });
  assert.deepEqual(await run(word(1), word(0), word(1)), { approvals: [], unresolved: [] });
  assert.equal((await run(word(1), '0x', '0x')).unresolved.length, 1);
});

test('retains unresolved allowances but omits tokens with no deployed code', async () => {
  const rpc = stubRpc((method, [address]) => method === 'eth_call'
    ? { error: 'RPC rejected state request' } : { value: address === token ? '0x6080' : '0x' });
  assert.deepEqual(await resolveApprovals(rpc, '0xdead', owner, [erc20, { ...erc20, token: token2 }]), {
    approvals: [], unresolved: [{ ...erc20, reason: 'RPC rejected state request' }],
  });
});

test('matches drainer evidence per chain and caches source lookups per spender', async () => {
  const drainer = { label: 'Example', source: 'https://example.com' };
  const rpc = stubRpc(() => ({ value: '0x6080' }));
  let requests = 0;
  const http = async () => {
    requests++;
    return { status: 404, data: { chainId: '1', address: spender, match: null } };
  };
  const approvals = await assessRisk(http, rpc, 1, '0xdead', [
    { ...erc20, unlimited: true }, { ...operator, token: token2, unlimited: true },
  ], new Map([['1:' + spender, drainer], ['56:' + other, drainer]]), true);
  assert.equal(requests, 1);
  assert.deepEqual(approvals.map(({ flags }) => flags), Array(2).fill(['known-drainer', 'unlimited', 'unverified-spender']));
  assert.deepEqual(approvals[0].drainer, drainer);
});

test('no-code and delegated spenders do not have verified source', async () => {
  const http = () => assert.fail('source lookup should not run');
  const rpc = stubRpc((_, [address]) => ({ value: address === spender ? '0x' : '0xef0100' + spender.slice(2) }));
  const result = await assessRisk(http, rpc, 1, '0xdead', [
    { ...erc20, unlimited: false }, { ...erc20, spender: other, unlimited: false },
  ], new Map(), true);
  assert.deepEqual(result.find((row) => row.spender === spender).flags, ['no-code-spender']);
  assert.deepEqual(result.find((row) => row.spender === other).flags, ['delegated-spender', 'verification-unknown']);
});

test('Sourcify failures and mismatched responses are not unverification claims', async () => {
  const lookup = (status, data) => sourcify(async () => ({ status, data }), 1, spender);
  assert.equal(await lookup(404, { error: 'unknown route' }), 'unknown');
  assert.equal(await lookup(404, { chainId: '1', address: spender, runtimeMatch: 'exact_match' }), 'unknown');
  assert.equal(await lookup(200, { chainId: '1', address: spender, runtimeMatch: 'exact_match' }), 'verified');
  assert.equal(await lookup(200, { chainId: '1', address: spender, runtimeMatch: null }), 'not-found');
  assert.equal(await lookup(200, { chainId: '1', address: other, runtimeMatch: 'exact_match' }), 'unknown');
  assert.equal(await sourcify(() => { throw new Error('429'); }, 1, spender), 'unknown');
});

test('Routescan visits each approval topic and every full page', async () => {
  const visited = [];
  const source = routescan(async (_, url) => {
    const { searchParams: p } = new URL(url);
    const topic = p.get('topic0');
    const page = Number(p.get('page'));
    assert.equal(p.get('topic1'), addr(owner));
    assert.equal(p.get('toBlock'), '100');
    visited.push([topic, page]);
    const result = topic === APPROVAL && page <= 2
      ? [{ ...log(topic, word(1)), blockNumber: page, logIndex: '0x' }] : [];
    return { data: { status: '1', result } };
  }, 1, { pageSize: 1 });
  assert.equal((await collect(source.logs(owner, 100))).length, 2);
  assert.deepEqual(visited, [[APPROVAL, 1], [APPROVAL, 2], [APPROVAL, 3], [APPROVAL_FOR_ALL, 1]]);
});

test('Routescan reports repeated pages and provider errors instead of a clean scan', async () => {
  const repeat = routescan(async () => ({
    data: { status: '1', result: [{ ...log(APPROVAL, word(1)), blockNumber: 12, logIndex: 0 }] },
  }), 1, { pageSize: 1 });
  await assert.rejects(collect(repeat.logs(owner, 100)), /overlapping or unordered/);
  const fail = routescan(async () => ({ data: { status: '0', message: 'NOTOK', result: [] } }), 1);
  await assert.rejects(collect(fail.logs(owner, 100)), /rejected the log query/);
});

test('Routescan narrows timed-out ranges and resumes at the last block without a gap', async () => {
  const visits = [];
  const source = routescan(async (_, url) => {
    const { searchParams: p } = new URL(url);
    if (p.get('topic0') === APPROVAL_FOR_ALL) return { data: { status: '1', result: [] } };
    const [from, to, page] = ['fromBlock', 'toBlock', 'page'].map((key) => Number(p.get(key)));
    visits.push([from, to, page]);
    if (to === 100 && from === 0 && page === 2) return {
      data: { status: '0', message: 'Timeout reached, please use a narrower block range', result: null },
    };
    const rows = [10, 11, 80].filter((n) => n >= from && n <= to && (n === 10 || from > 0));
    const result = rows.slice(page - 1, page).map((blockNumber) => ({ ...log(APPROVAL, word(1)), blockNumber, logIndex: '0x' }));
    return { data: { status: '1', result } };
  }, 1, { pageSize: 1 });
  const logs = await collect(source.logs(owner, 100));
  assert.deepEqual([...new Set(logs.map(({ blockNumber }) => blockNumber))], [10, 11, 80]);
  assert.deepEqual(visits.slice(0, 3), [[0, 100, 1], [0, 100, 2], [10, 55, 1]]);
  assert.ok(visits.some(([from, to]) => from === 56 && to === 100));
});

test('Envio follows next_block and uses an exclusive upper bound', async () => {
  const visited = [];
  const source = envio(async (_, url, { body, headers }) => {
    assert.equal(url, 'https://eth.hypersync.xyz/query');
    assert.equal(headers.authorization, 'Bearer test');
    assert.equal(body.to_block, 101);
    assert.deepEqual(body.logs[0].topics, [[APPROVAL, APPROVAL_FOR_ALL], [addr(owner)]]);
    visited.push(body.from_block);
    return { data: { next_block: body.from_block === 0 ? 95 : 101, data: [{ logs: [{
      address: token, block_number: body.from_block, topic0: APPROVAL, topic1: addr(owner), topic2: addr(spender), data: word(1),
    }] }] } };
  }, 'eth', 'test');
  assert.equal((await collect(source.logs(owner, 100))).length, 2);
  assert.deepEqual(visited, [0, 95]);
  const stale = envio(async () => ({ data: { next_block: 0, data: [] } }), 'eth', 'test');
  await assert.rejects(collect(stale.logs(owner, 100)), /did not advance/);
});

test('RPC maps shuffled replies by ID without turning a missing reply into a zero allowance', async () => {
  const rpc = rpcClient(async (_, __, { body }) => ({ data: [
    { jsonrpc: '2.0', id: body[2].id, result: '0x' },
    { jsonrpc: '2.0', id: body[0].id, error: { code: 3, message: 'execution reverted' } },
  ] }), 'https://example.com');
  const calls = Array(3).fill(['eth_call', []]);
  assert.deepEqual(await rpc.batch(calls), [
    { error: 'execution reverted', revert: true }, { error: 'invalid RPC response' }, { value: '0x' },
  ]);
});

test('RPC and history must agree on the snapshot chain and block hash', async () => {
  const rpc = (chainId, snapshotHash) => async (_, __, { body }) => {
    const respond = ({ id, method }) => ({ id, jsonrpc: '2.0', result: method === 'eth_chainId' ? chainId :
      method === 'eth_getBlockByNumber' ? { number: '0x10', hash: snapshotHash } : '0x' });
    return { data: Array.isArray(body) ? body.map(respond) : respond(body) };
  };
  const chain = { id: 1, rpc: ['https://example.com'] };
  const head = { number: 16, hash };
  assert.equal((await connectRpc(rpc('0x1', hash), chain, head)).tag, '0x10');
  await assert.rejects(connectRpc(rpc('0x38', hash), chain, head), /chain ID mismatch/);
  await assert.rejects(connectRpc(rpc('0x1', word(15)), chain, head), /disagree/);
});

test('RPC fails over state reads only to a provider on the pinned block', async () => {
  const chain = { id: 1, rpc: ['primary', 'wrong', 'alternate'] };
  let primaryReads = 0;
  const http = async (_, url, { body }) => {
    const respond = ({ id, method }) => ({ id, jsonrpc: '2.0', result: method === 'eth_chainId' ? '0x1' :
      method === 'eth_getBlockByNumber' ? { number: '0x10', hash: url === 'wrong' ? word(15) : hash } :
        method === 'eth_getCode' ? '0x' : word(42) });
    if (Array.isArray(body) && body[0].method === 'eth_call') {
      if (url === 'wrong') assert.fail('must not read state from a mismatched block');
      if (url === 'primary') {
        primaryReads++;
        throw new Error('provider outage');
      }
    }
    return { data: Array.isArray(body) ? body.map(respond) : respond(body) };
  };
  const snapshot = await connectRpc(http, chain, { number: 16, hash });
  assert.deepEqual(await snapshot.rpc.batch([['eth_call', [{ to: token, data: '0x' }, snapshot.tag]]]), [{ value: word(42) }]);
  assert.equal(primaryReads, 1);
});

test('transport retries throttle errors and does not expose credential-bearing URLs', async () => {
  let calls = 0;
  const get = httpClient({
    fetcher: async () => ++calls === 1 ? new Response(null, { status: 429 }) : Response.json({ ok: true }),
    pause: async () => {},
  });
  assert.deepEqual(await get('RPC', 'https://example.com/api/sensitive'), { status: 200, data: { ok: true } });
  const offline = httpClient({ fetcher: async () => { throw new Error('sensitive'); }, pause: async () => {} });
  await assert.rejects(offline('RPC', 'https://example.com/api/sensitive'), /^Error: RPC: request or response failed$/);
});

const cli = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL('./cli.js', import.meta.url)), ...args], {
  env: { ...process.env, ENVIO_API_TOKEN: '' }, encoding: 'utf8',
});

test('CLI validates inputs, serves metadata, and distinguishes a missing indexer from zero results', () => {
  assert.match(cli('--help').stdout, /Usage: approval-scan/);
  assert.match(cli('--version').stdout, /^0\.1\.0\s*$/);
  assert.equal(cli('not-a-wallet').status, 1);
  assert.equal(cli(owner, '--chains', 'constructor').status, 1);
  const result = cli(owner, '--chains', 'base', '--json');
  assert.equal(result.status, 2);
  const { schemaVersion, chains } = JSON.parse(result.stdout);
  assert.equal(schemaVersion, 1);
  assert.equal(chains[0].status, 'failed');
  assert.match(chains[0].error, /ENVIO_API_TOKEN/);
});
