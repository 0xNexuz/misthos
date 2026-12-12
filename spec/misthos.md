# Misthos: payroll streams

> Specification of the Misthos protocol: a team treasury whose signers can pay
> out only as salary streams to an approved roster.

## Overview

A team keeps its funds in a **treasury**: a
[contracts-library](https://github.com/input-output-hk/contracts-library)
`smart_wallet` whose M-of-N signers live in a `settings` instance. The treasury
lists one delegated spender script, **`payroll_spender`** (this project). The
wallet invokes it on every spend, so funds can leave only in a transaction the
payroll rule approves: one whose outflow is locked in `vesting/linear` streams
to members of a roster, within a cap, a length range and a claim window.

Contributors claim from their streams with the library's vesting contract.
Misthos adds no validator on the claim side.

## Actors

| Actor        | Role |
|--------------|------|
| Owner (admin) | The credential fixed in the wallet when it is opened. Sets and changes the policy (`UpdatePermissions`), changes the signers (settings), may `Close` the wallet. **Not bound by the payroll rule.** |
| Signers      | The M-of-N members in the settings instance. Run payroll. Bound by the payroll rule. |
| Contributor  | A credential on the roster. Beneficiary of streams; claims accrued pay. |
| Recovery     | The credential in the policy that may take unclaimed pay after a stream's recovery time. |
| Payer        | Whoever builds and funds the fees of a payroll transaction (a signer in practice). |

## Assets

- **Treasury NFT**: one token named `MISTHOS` under the wallet's own policy. It
  marks the wallet UTxO; value at the wallet address without it is not the
  treasury.
- **Signers NFT**: the settings instance's token.
- **Treasury funds**: ada at the wallet UTxO. Native tokens may be deposited
  but cannot leave through payroll.
- **Stream**: a UTxO at the `vesting/linear` script holding ada and an inline
  `VestingDatum`.

## Validators

### `payroll_spender` (withdraw-0 script, this project)

Parameters: `wallet: Credential`, `wallet_token_name: AssetName`,
`vesting_script: ScriptHash`. Each treasury therefore has its own script hash.

Configuration (its `Data` in the wallet datum's `spenders` map):

| Field | Meaning |
|-------|---------|
| `roster: List<Credential>` | Who may be paid. |
| `recovery: Credential` | Every stream's `locker`. |
| `max_per_stream: Int` | Most lovelace one stream may pay. |
| `min_duration: Int` | Shortest stream, ms. |
| `max_duration: Int` | Longest stream, ms; also the furthest ahead a stream may start. |
| `claim_window: Int` | Least time, ms, between a stream's end and its recovery time. |

A configuration is valid when the roster is non-empty and has no duplicates,
the cap is positive, `0 < min_duration <= max_duration` and
`claim_window > 0`.

Handlers:

- `publish`: registers the script, accepting only a valid configuration.
- `withdraw`: the payroll rule below.

### Library validators used as shipped

- `smart_wallet`: holds the funds, checks the M-of-N signatures against the
  settings instance, requires every listed spender script to run.
- `settings`: holds `{members, threshold}`.
- `vesting/linear`: releases a stream linearly to its beneficiary; lets the
  locker recover the remainder after `recovery_time`. It does not validate a
  lock when it is created.

## The payroll rule

With `deadline` = the transaction's validity upper bound, a spend of the
treasury passes only if all hold:

1. The configuration in the wallet's continuation equals the one in its input.
2. The validity range has a finite upper bound.
3. Every script-locked input belongs to the wallet (no other contract's input
   in the same transaction).
4. The wallet's native tokens are unchanged between input and continuation.
5. Every output whose payment credential is the vesting script is a valid
   stream, and no two name the same beneficiary:
   - no staking credential, no reference script, an inline `VestingDatum`;
   - value is ada only and equals the single `VestedAsset.total`;
   - `0 < amount <= max_per_stream`;
   - `beneficiary` is on the roster and `locker == recovery`;
   - `deadline <= start_time <= deadline + max_duration`;
   - `min_duration <= end_time - start_time <= max_duration`;
   - `recovery_time >= end_time + claim_window`.
6. The streams' total is at least the ada that left the wallet, where "left"
   is measured against the NFT-bearing continuation only.

## Transactions

| Transaction | Spends | Creates | Authorised by |
|-------------|--------|---------|---------------|
| Launch signers | a seed UTxO | settings UTxO + NFT | admin |
| Open treasury | a seed UTxO | wallet UTxO + `MISTHOS` NFT (5 ada), registers `payroll_spender` | admin |
| Deposit | wallet UTxO | wallet UTxO with more value | anyone |
| Payroll run | wallet UTxO (ref: settings) | wallet continuation + one stream per contributor | M-of-N signers + payroll rule |
| Claim | a stream | remainder of the stream + payment to the beneficiary | beneficiary |
| Recover | a stream after `recovery_time` | payment to the recovery credential | recovery |
| Update policy / Close | wallet UTxO | new wallet datum / nothing | admin |

The last two rows are library behaviour with no Misthos tooling.

## Invariants

1. **Roster only.** Ada that leaves the treasury in a signer-authorised spend
   sits in streams whose beneficiaries are on the roster.
2. **Bounded.** No stream exceeds the cap; no contributor gets two streams in
   one run; a stream's length is within the policy's range.
3. **No instant or deferred payout.** A stream starts no earlier than its
   transaction can land and no later than `max_duration` after it.
4. **Always claimable.** A stream has positive length and an inline datum that
   matches exactly what is locked, so the vesting contract can always release
   it.
5. **Claim window.** Unclaimed pay cannot be recovered before
   `end_time + claim_window`.
6. **No double counting.** A payroll transaction spends no other script input,
   so its streams cannot also satisfy another contract.
7. **Policy is stable under payroll.** A payroll run cannot change the roster,
   the cap or any other field.

## Out of scope

- The owner. It can change the policy or close the treasury (library design).
  Invariants 1 to 7 are guarantees about what **signers** can do.
- How often payroll runs: there is a cap per stream, not a budget per period.
- Stablecoins and other native tokens: payroll is ada only.
- Cancelling a stream: linear vesting has no early cancel.
- A protocol fee: planned (0.25% of the amount streamed), not implemented.
