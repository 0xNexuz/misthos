# Misthos

**Payroll streams for Cardano teams.** A team treasury whose signers can pay out only as salary streams to an approved roster, within a policy the owner sets. Contributors claim their pay as it accrues.

**Live on preprod:** https://misthos-umber.vercel.app · **Pitch:** [`pitch/misthos-pitch.pdf`](pitch/misthos-pitch.pdf) · **Demo video (86 s, local devnet):** [`pitch/misthos-demo.mp4`](pitch/misthos-demo.mp4)

*Misthos* (μισθός) is Greek for wages.

Built for the Cardano DevX Hackathon 2026 with [`cardano-init`](https://github.com/input-output-hk/cardano-init) and the [ContractsLibrary](https://github.com/input-output-hk/contracts-library).

## Team

| Name | Role | GitHub |
|------|------|--------|
| Eleazar Ekhosu | Solo builder | [@0xNexuz](https://github.com/0xNexuz) |

## The problem

Cardano projects pay contributors out of shared wallets. A plain multisig answers "did enough people sign?" and nothing else: any quorum can send any amount to any address. Paying people on a schedule means a signing round per person per payday, and paying in advance means trusting that the work will follow.

This is how most ecosystem money moves today:

- Project Catalyst has funded 2,091 projects and distributed over ₳200 million ([Catalyst Horizons 2025](https://projectcatalyst.io/reports/horizons2025.pdf)). Milestone money reaches a team's wallet in lump sums, largely in advance ([how milestones are paid](https://docs.projectcatalyst.io/previous-funds/fund11-docs/project-onboarding/how-to-submit-project-milestones/approval-and-payment-of-milestones)). What the team does with it afterwards is on trust.
- The 2026 Intersect budget process drew 69 proposals asking for ₳331.6 million ([Cardano Foundation](https://cardanofoundation.org/blog/voting-decisions-2026-intersect-budget-process)). Every funded vendor then has to pay its own people from a wallet.
- The share of crypto workers paid in crypto tripled in a year, from 3% to 9.6% ([Pantera survey, via Blockworks](https://blockworks.co/news/stablecoins-salaries-2024-pantera-survey)).

Between "the grant arrived" and "the contributor was paid" there is no on-chain rule. Misthos puts one there.

## What Misthos does

1. **A team opens a treasury.** It is a ContractsLibrary smart wallet, with its M-of-N signers held in a ContractsLibrary settings instance.
2. **The treasury carries a payroll rule.** This project's validator, `payroll_spender`, is attached to the wallet as a delegated script. From then on the wallet's funds can leave only as salary streams to people on the roster, within a cap per stream and a maximum stream length.
3. **Signers run payroll.** One transaction opens a stream per contributor. Each stream is a ContractsLibrary linear vesting lock.
4. **Contributors claim.** Pay accrues evenly over the stream's period and can be claimed at any time, in part or in full.

A signing quorum cannot pay someone off the roster, pay over the cap, back-date a stream into an instant payout, start a stream years from now, take unclaimed pay back before the claim window has passed, or lock funds under a schedule that can never be claimed. The validator rejects all of these on-chain.

The rule binds the **signers**, the people who run payroll day to day. The treasury's **owner** (its admin) sets the policy and is not bound by it: see [Trust model](#trust-model).

## Who it is for, and how it earns

**Who pays.** Teams that hold shared funds and pay people from them: Catalyst-funded teams, Intersect budget vendors, DAOs and Cardano startups with remote contributors. The buyer is whoever answers for the money (a founder, a treasurer, a grant administrator). What they buy is a guarantee they can show a funder: the operators of this wallet can only pay the agreed people, within agreed limits, over time.

**How it earns.** A protocol fee of **0.25% of the amount streamed**, charged on each payroll run and paid by the treasury. Nothing to open a treasury, deposit or claim.

| Ada streamed through Misthos per year | Fee income at 0.25% |
|---|---|
| ₳1 million | ₳2,500 |
| ₳10 million | ₳25,000 |
| ₳100 million | ₳250,000 |

Status: the fee is the business model, **not yet enforced on-chain**. The payroll rule today has no fee output. It is the first item after the hackathon, as one more check in `payroll_spender`.

**Why now.**

- The ContractsLibrary (preview, 2026) ships the smart wallet, settings and vesting contracts this is composed from. Before it, a team would have had to write and audit all of that itself.
- Cardano governance now pays vendors through contracts with milestones and oversight keys, so funders already expect on-chain controls on how budgets are spent.
- Streaming alone is a feature, not a business: Sablier Labs, which pioneered token streaming, stopped development in July 2026 saying as much ([The Defiant](https://thedefiant.io/news/defi/sablier-labs-enters-maintenance-mode-halts-development)). Misthos does not sell streaming. It sells spending control for treasuries, and uses streams as the payment rail.

**What would have to be true.** At 0.25%, fee income only matters at tens of millions of ada a year, so the route to a real business is stablecoin payroll (the rule is ada-only today) and funders requiring a payroll rule as a grant condition.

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

1. The rule's own configuration (roster, cap, stream length, claim window) is carried forward unchanged. Only the admin can change it, through the wallet's `UpdatePermissions` (this project ships no command for that yet).
2. The transaction has a finite validity upper bound.
3. No script input other than the treasury's is spent, so the streams counted here cannot also be counted by another contract in the same transaction.
4. No native token leaves the treasury: payroll moves ada only.
5. Every output at the vesting script is a valid stream, one per beneficiary:
   - inline datum, no reference script, no staking credential, ada only;
   - the amount locked equals the amount the schedule protects;
   - the amount is positive and within the cap;
   - the beneficiary is on the roster and the recovery party is the configured one;
   - it starts no earlier than the transaction can land and no later than one maximum stream length after it, and its length is within the allowed range;
   - unclaimed pay cannot be recovered until the claim window after the stream's end has passed.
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

- **On preprod** (the default): connect a browser wallet extension (Lace, Eternl) set to preprod. The page reads the provider key from `off-chain/.env.local` and shows the demo treasury in `off-chain/treasury.json`. Only that treasury's signer can run its payroll, so the page also offers **Open your own treasury**: two transactions, with your own address on the roster, and you can deposit, pay yourself and claim. A treasury you open is remembered in your browser.
- **Hosted**: the same app runs at https://misthos-umber.vercel.app. There the provider key stays on the server (`frontend/api/bf.js` forwards only chain reads and transaction submission).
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
Deployed on **preprod** on 12 December 2026. Every value below can be checked on
[preprod.cardanoscan.io](https://preprod.cardanoscan.io).

| Part | What | Value |
| --- | --- | --- |
| Treasury (smart wallet) | script address | `addr_test1wz949jxqf7cn9hx7zxklwddz9wd9pfuqzhu23dsppfjvyfgy37w8t` |
| Treasury (smart wallet) | policy ID | `8b52c8c04fb132dcde11adf735a22b9a50a78015f8a8b6010a64c225` |
| Signers (settings) | script address | `addr_test1wqwg38v6f0qzpgmyq87fjpfncvu80hd7uswgvspydqxs8vskk9pkw` |
| Signers (settings) | policy ID | `1c889d9a4bc020a36401fc990533c33877ddbee41c864024680d03b2` |
| Payroll rule (`payroll_spender`, withdraw-0) | script hash | `ef14c281a33f362e28844c706caf1bd2b9154bbdacaf61029afbc181` |
| Payroll rule (`payroll_spender`, withdraw-0) | reward address | `stake_test17rh3fs5p5vlnvt3gs3x8qm90r0ftj92thkk27cgzntaurqg5z0g7s` |
| Streams (vesting) | script address | `addr_test1wq3dukum8kmu960hemu584wg5mnxwxf3zsege9nkya4ghvg0mmkaq` |
| Streams (vesting) | script hash | `22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1` |

The treasury is 1-of-1 (one key is owner, signer and recovery), with a cap of 1,000 ada
per stream, stream lengths from 1 minute to 31 days and a 30-day claim window. Its
seeds are in `off-chain/treasury.json`, so the CLI and the frontend in this repo point
at this deployment. In the payroll run below the treasury pays its own operator, which
shows the mechanics end to end.

### Transactions on preprod

One full cycle, run with the CLI in this repo:

| Step | Command | Transaction |
| --- | --- | --- |
| Launch the signers | `just open` | [`a307b9d3…fec2`](https://preprod.cardanoscan.io/transaction/a307b9d338ec8f0e4d90ca96f9fac06d58784234000a20054f6e95aa9828fec2) |
| Open the treasury with the payroll rule | `just open` | [`541e52e9…c581`](https://preprod.cardanoscan.io/transaction/541e52e9b52179599876d8383a5cf7a0931e3837165751c4f060cf073a8ec581) |
| Deposit 100 ada | `just deposit 100` | [`df55997d…0b6b`](https://preprod.cardanoscan.io/transaction/df55997dc82941f846445c9074a10738f7103b1e1a2b79852c86e84ec2010b6b) |
| Payroll run: 20 ada streamed over 10 minutes | `just pay <payee> 20 10` | [`9ab839dd…8f98`](https://preprod.cardanoscan.io/transaction/9ab839dd1bbab5e69c4625aebc411ac239b075b687b46c8a7d7fdb645fd78f98) |
| Contributor claims 15.8 ada part-way through | `just claim` | [`dcdcd95d…5fe9`](https://preprod.cardanoscan.io/transaction/dcdcd95d0441ca2733d5dc982bfc48efb8512f1507c1149580b506dc35e05fe9) |
<!-- PREPROD-END -->

Misthos scripts are parameterised per treasury (each treasury has its own one-shot seed), so the addresses above are those of the reference treasury in `off-chain/treasury.json`. `just status` prints them for any treasury.

## Tests

| Layer | Where | What it covers |
|-------|-------|----------------|
| On-chain | `on-chain/lib/misthos/payroll.test.ak` | 43 tests: honest payroll runs, then every way a quorum could try to move funds past the rule. |
| Devnet end-to-end | `off-chain/src/misthos.integration.test.ts` | Opens a 2-of-2 treasury on a real local chain, funds it, shows five bad runs rejected for the right reason, runs payroll, and has the contributor claim. |
| Scaffold | `giftcard` tests | The `cardano-init` example, kept passing. |

Every check in the rule's `and` blocks (23 of them) was removed in turn; each removal makes at least one test fail.

## Trust model

| Role | Who | What it can do |
|------|-----|----------------|
| **Owner (admin)** | One credential fixed when the treasury is opened | Change the policy (roster, cap, lengths) with `UpdatePermissions`, change the signers, or `Close` the treasury and take what is left. This is the ContractsLibrary smart wallet's design, and **the payroll rule does not bind the owner**. |
| **Signers** | The M-of-N set in the settings instance | Run payroll. Bound by the rule: they can move funds only as valid streams to the roster. |
| **Contributors** | The roster | Claim their own streams. Nobody else can. |
| **Recovery** | A credential in the policy | Take what a contributor left unclaimed, but only after the stream's end plus the claim window (enforced on-chain). |

So Misthos is separation of duties, not a trustless vault: an owner delegates payroll to operators who cannot misuse it. The owner should be a cold key, a multisig or a DAO's own script credential. In this repository's demo deployment and in the web app, the owner, the single signer and the recovery party are all the same key, which demonstrates the mechanics but not the separation.

## Security notes and limitations

- **Unaudited.** This project and ContractsLibrary v0.2.0 (a preview release) are not audited. Testnet use only.
- **Streams cannot be cancelled.** Linear vesting has no early cancel, so a contributor who leaves still collects the rest of an open stream. The policy's maximum stream length bounds this; keep pay periods short.
- **The budget is per stream.** The rule caps each stream and allows one stream per contributor per run. It does not cap total spend per month; the signing quorum still decides how often payroll runs.
- **Payroll is ada only.** Native tokens cannot leave the treasury through the rule.
- **Payroll runs alone.** A payroll transaction may not spend any other script input. This prevents double satisfaction at the cost of composability.
- **Unclaimed pay** can be recovered by the configured recovery key once the claim window after a stream's end has passed. The window is part of the policy (30 days in the CLI and the web app) and the rule enforces it on-chain. The recovered ada goes to that key, not back into the treasury automatically.
- **No policy tooling yet.** Changing the roster or the cap (`UpdatePermissions`), recovering unclaimed pay and closing a treasury are supported by the contracts but have no command or button here.
- **Streams share one script address.** The ContractsLibrary vesting script is not parameterised, so every project's locks sit at the same address. Misthos finds a contributor's streams by reading that address and filtering by beneficiary, which gets slower as the address fills, and "My pay" shows any vesting lock that names the connected key, whichever treasury created it.
- **The hosted proxy is open.** Anyone can read chain data and submit transactions through `/api/bf` on the deployment's provider quota. The key itself never reaches the browser.
- **Multi-signature.** The library and the end-to-end test run M-of-N treasuries (2-of-2 in the test). The CLI and the web page open and sign 1-of-1 treasuries only.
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
├── pitch/          # Pitch deck (PDF) and demo video
└── spec/           # Protocol notes: spec/misthos.md
```

The `giftcard` validator and its tests are the example that `cardano-init` generates; they are kept as generated.

## License

Apache-2.0, matching the ContractsLibrary.
