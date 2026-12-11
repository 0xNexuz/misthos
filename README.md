# Misthos

**Payroll streams for Cardano teams.** A team treasury whose funds can only leave as salary streams to an approved roster. Contributors claim their pay as it accrues.

*Misthos* (μισθός) is Greek for wages.

Built for the Cardano DevX Hackathon 2026 with [`cardano-init`](https://github.com/input-output-hk/cardano-init) and the [ContractsLibrary](https://github.com/input-output-hk/contracts-library).

## Team

| Name | Role | GitHub |
|------|------|--------|
| Eleazar Ekhosu | Solo builder | [@0xNexuz](https://github.com/0xNexuz) |

## The problem

Cardano projects pay contributors out of shared wallets. A plain multisig answers "did enough people sign?" and nothing else: any quorum can send any amount to any address. Paying people on a schedule means a signing round per person per payday, and paying in advance means trusting that the work will follow.

## What Misthos does

1. **A team opens a treasury.** It is a ContractsLibrary smart wallet, with its M-of-N signers held in a ContractsLibrary settings instance.
2. **The treasury carries a payroll rule.** This project's validator, `payroll_spender`, is attached to the wallet as a delegated script. From then on the wallet's funds can leave only as salary streams to people on the roster, within a cap per stream and a maximum stream length.
3. **Signers run payroll.** One transaction opens a stream per contributor. Each stream is a ContractsLibrary linear vesting lock.
4. **Contributors claim.** Pay accrues evenly over the stream's period and can be claimed at any time, in part or in full.

A signing quorum cannot pay someone off the roster, pay over the cap, back-date a stream into an instant payout, or lock funds under a schedule that can never be claimed. The validator rejects all of these on-chain.

## How it is built

| Piece | Source | Role in Misthos |
|-------|--------|-----------------|
| `smart_wallet` | ContractsLibrary | The treasury. Holds funds, checks the M-of-N signatures, invokes the payroll rule on every spend. |
| `settings` | ContractsLibrary | Holds the signers and threshold, changeable without redeploying the wallet. |
| `vesting/linear` | ContractsLibrary | Each salary stream. Releases pay linearly; the beneficiary claims. |
| `payroll_spender` | **This project** (`on-chain/`) | The payroll rule: a withdraw-0 script in the wallet's `spenders` map. |

All three library contracts are load-bearing: remove any one and the product stops working.

### The payroll rule

`on-chain/lib/misthos/payroll.ak`, run on every spend of the treasury:

1. The rule's own configuration (roster, cap, stream length) is carried forward unchanged. Only the admin can change it, through the wallet's `UpdatePermissions`.
2. The transaction has a finite validity upper bound.
3. No script input other than the treasury's is spent, so the streams counted here cannot also be counted by another contract in the same transaction.
4. No native token leaves the treasury: payroll moves ada only.
5. Every output at the vesting script is a valid stream, one per beneficiary:
   - inline datum, no reference script, ada only;
   - the amount locked equals the amount the schedule protects;
   - the amount is positive and within the cap;
   - the beneficiary is on the roster and the recovery party is the configured one;
   - it starts no earlier than the transaction can land, ends before its recovery time, and its length is within the allowed range.
6. The streams lock at least as much ada as leaves the treasury.

The ContractsLibrary vesting spec notes that a lock is not validated on-chain and a malformed one can strand funds. Rule 5 closes that gap for every lock a payroll run creates.

## Quick start

Requirements: [`just`](https://just.systems), Node.js 22, [Aiken](https://aiken-lang.org) v1.1.24, and [Yaci DevKit](https://devkit.yaci.xyz) 0.12 for the devnet tests. Linux or macOS; on Windows use WSL2 (Yaci DevKit does not run on native Windows).

```bash
just build      # compile the validators, build the off-chain library, type-check the frontend
just test       # on-chain tests, off-chain tests, then end-to-end tests on a local devnet
just frontend   # serve the web app at http://localhost:5173
```

`just test` starts an ephemeral devnet, runs the tests against it and tears it down. It takes 10 to 20 minutes, most of it waiting for devnet blocks.

### Configuration

Copy `off-chain/.env.example` to `off-chain/.env.local` (gitignored) and fill in:

- `DEMETER_API_KEY`: a Demeter Blockfrost port key for preprod, **or** `BLOCKFROST_PROJECT_ID`: a blockfrost.io project id for preprod.
- `MNEMONIC`: a throwaway test wallet, used by the command-line tool only.

The network is set in the root `.env` (`CARDANO_NETWORK=preprod`).

### The frontend

```bash
just frontend
```

- **On preprod** (the default): connect a browser wallet extension (Lace, Eternl) set to preprod. The page reads the provider key from `off-chain/.env.local` and shows the treasury in `off-chain/treasury.json`.
- **On a local devnet**: run `just -f devnet/Justfile dev` in another terminal first. The page then offers built-in test wallets (an admin and two contributors) funded from the devnet faucet, so the whole flow can be tried with no extension and no keys.

The page signs with the connected wallet; it never reads `MNEMONIC`.

### The command line

```bash
just open <payee>[,<payee>...] [maxAda] [maxDays]   # open a treasury; saves off-chain/treasury.json
just status                                         # balance, policy, script addresses
just deposit <ada>                                  # fund the treasury
just pay <payee> <ada> <minutes>                    # open a salary stream
just streams [payee]                                # list open streams
just claim                                          # claim what has accrued
```

A `<payee>` is a bech32 address or a 56-hex payment key hash.

## Preprod deployment

<!-- PREPROD-START -->
Not deployed yet. This section will list the script addresses and policy IDs.
<!-- PREPROD-END -->

Misthos scripts are parameterised per treasury (each treasury has its own one-shot seed), so the addresses above are those of the reference treasury in `off-chain/treasury.json`. `just status` prints them for any treasury.

## Tests

| Layer | Where | What it covers |
|-------|-------|----------------|
| On-chain | `on-chain/lib/misthos/payroll.test.ak` | 36 tests: honest payroll runs, then every way a quorum could try to move funds past the rule. |
| Devnet end-to-end | `off-chain/src/misthos.integration.test.ts` | Opens a 2-of-2 treasury on a real local chain, funds it, shows four bad runs rejected for the right reason, runs payroll, and has the contributor claim. |
| Scaffold | `giftcard` tests | The `cardano-init` example, kept passing. |

Each check in the payroll rule was removed in turn to confirm that a test fails without it.

## Security notes and limitations

- **Unaudited.** This project and ContractsLibrary v0.2.0 (a preview release) are not audited. Testnet use only.
- **Streams cannot be cancelled.** Linear vesting has no early cancel, so a contributor who leaves still collects the rest of an open stream. The policy's maximum stream length bounds this; keep pay periods short.
- **The budget is per stream.** The rule caps each stream and allows one stream per contributor per run. It does not cap total spend per month; the signing quorum still decides how often payroll runs.
- **Payroll is ada only.** Native tokens cannot leave the treasury through the rule.
- **Payroll runs alone.** A payroll transaction may not spend any other script input. This prevents double satisfaction at the cost of composability.
- **Unclaimed pay** can be recovered by the configured recovery key after a stream's recovery time (30 days after it ends, by default). The recovered ada goes to that key, not back into the treasury automatically.
- **Multi-signature in the browser.** The library and the tests support M-of-N signing; the web page signs 1-of-1 treasuries only.
- **Streams start about 3 minutes after a run.** The rule requires a stream to start no earlier than the transaction's validity window ends.

## Project layout

```
misthos/
├── Justfile        # build / test / frontend / Misthos commands
├── on-chain/       # Aiken: validators/payroll_spender.ak, lib/misthos/payroll.ak (+ tests)
├── off-chain/      # MeshJS: src/misthos.ts (library), src/misthos-cli.ts (commands), tests
├── frontend/       # Vite + React web app over the off-chain library
├── devnet/         # Yaci DevKit: local chain for the end-to-end tests
├── blueprint/      # CIP-57 blueprint produced by the on-chain build
├── pitch/          # Pitch deck (PDF)
└── spec/           # Protocol notes
```

The `giftcard` validator and its tests are the example that `cardano-init` generates; they are kept as generated.

## License

Apache-2.0, matching the ContractsLibrary.
