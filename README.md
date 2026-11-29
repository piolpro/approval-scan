# approval-scan

A read-only CLI that lists open ERC-20 allowances and ERC-721 approvals at a finalized block. It flags unlimited approvals, spenders whose bytecode has no Sourcify verification match, and spenders on a small, source-linked drainer list. It never connects to a wallet or builds, signs, or sends transactions.

## Quick start

Requires Node.js 22+. No npm account, wallet connection, or private key is needed.

```sh
npx --yes github:piolpro/approval-scan#v0.1.0 0xbff659b466eba573a860af653753239186fcaa59 --chains ethereum
```

You can also install the npm tarball from the [GitHub release](https://github.com/piolpro/approval-scan/releases/latest), or run `node cli.js --help` from a checkout. Wallets are 20-byte hex addresses; resolve ENS names before scanning.

| History provider | Setup | Chains |
| --- | --- | --- |
| Routescan | No key by default; optional `ROUTESCAN_API_KEY` for higher limits | Ethereum, Avalanche C-Chain, Mantle |
| Envio HyperSync | Set `ENVIO_API_TOKEN` ([free token instructions](https://docs.envio.dev/docs/HyperSync/api-tokens)) | Ethereum, Arbitrum One, Base, OP Mainnet, Polygon PoS, BNB Smart Chain, Avalanche C-Chain, Mantle |

By default, the CLI scans all available chains for the configured history provider. Use `--chains ethereum,base` to narrow a scan, `--chains all` to explicitly request every chain, or `--json` for structured output. An explicitly requested chain without a usable history provider is reported as failed, not as zero approvals. You can override a chain's public JSON-RPC with `APPROVAL_SCAN_RPC_<CHAIN>`, for example `APPROVAL_SCAN_RPC_ETHEREUM` or `APPROVAL_SCAN_RPC_BASE`. The RPC needs to support JSON-RPC batches and state reads at the reported block.

```sh
approval-scan 0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045 --chains ethereum,base --json
```

## Live examples

These scans used public history and RPC endpoints with no API key. Counts will change as approvals are granted, spent, or revoked.

| Public address | Chain | Finalized scan block | Open | Flagged |
| --- | --- | ---: | ---: | ---: |
| [`0x37775d…70d20`](https://etherscan.io/address/0x37775dc9eb85b19dc46eea33c7a46eb522970d20) | Ethereum | 26520549 | 2 | 2 |
| [`0xbff659…aa59`](https://etherscan.io/address/0xbff659b466eba573a860af653753239186fcaa59) | Ethereum | 26520549 | 3 | 1 |
| [`0x7a16ff…5428`](https://snowtrace.io/address/0x7a16ff8270133f063aab6c9977183d9e72835428) | Avalanche | 101711430 | 8 | 4 |
| [`0x37775d…70d20`](https://explorer.mantle.xyz/address/0x37775dc9eb85b19dc46eea33c7a46eb522970d20) | Mantle | 103909954 | 0 | 0 |

## Reading a result

- `erc20`: nonzero `allowance(owner, spender)`, in raw token units. Full-width amounts are decimal strings in JSON.
- `erc721-token`: the wallet still owns the token ID and `getApproved` returns a nonzero spender.
- `erc721-operator`: `isApprovedForAll` is true for an ERC-721 collection, even if the owner currently holds no tokens in it.
- `unlimited`: an ERC-20 allowance of exactly `2^256 - 1`, or permission over every token ID in an ERC-721 collection.
- `unverified-spender`: Sourcify had no runtime-source match for the spender address. This is not a claim that no other explorer has source.
- `no-code-spender` / `delegated-spender`: an address without deployed bytecode, or an EIP-7702 delegated account, at the scan block.
- `verification-unknown`: source or bytecode verification could not be resolved. Use `--no-verify` to opt out of calls to Sourcify.
- `known-drainer`: the spender matched a chain-specific entry with public evidence. Verified source does not cancel this flag.

Add evidence with `--drainers path/to/list.json`. The file must be an array of objects with the same `chainId`, `spender`, `label`, and `source` fields as the [bundled list](drainers.json). An unflagged approval is **not** a safety verdict.

| Exit code | Meaning |
| --- | --- |
| 0 | All selected chains scanned successfully |
| 1 | Invalid arguments or local configuration |
| 2 | A chain failed or one or more approval state reads were unresolved |
| 3 | A complete scan found flags and `--fail-on-risk` was enabled |

## Coverage and limits

The scanner requests approval logs from genesis, follows the indexer's pagination, and checks discovered candidates with JSON-RPC at a block no newer than both the indexer and the RPC's finalized head. The output identifies that block per chain. A prior grant is not treated as open on the strength of a log alone: revoked permissions, spent allowances and token transfers are checked against state.

Coverage depends on provider health and indexing completeness. The scan cannot discover grants that never emitted a standard approval event, and it does not cover pending transactions, ERC-1155, Permit2's internal allowances, or unsubmitted signatures. If a collection does not identify itself via ERC-165, a potentially live operator approval is reported as unresolved rather than assumed to be ERC-721. Source verification is address-level, not a contract audit or proxy implementation check; the bundled drainer list is not exhaustive. Public providers receive the queried wallet address or its encoded event topic.

## Develop

```sh
npm ci
npm test
npm pack --dry-run
```

MIT licensed. No third-party runtime dependencies.
