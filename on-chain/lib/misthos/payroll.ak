//// Misthos — the payroll rule for a contracts-library smart wallet.
////
//// A team treasury is a `smart_wallet`. This module is the logic of one
//// delegated spender script attached to it: while the script is listed in the
//// wallet's `spenders` map, the wallet's funds can leave **only** as salary
//// streams — `vesting/linear` locks — to beneficiaries on an approved roster.
////
//// The vesting contract does not check a lock on-chain (its spec says a
//// malformed lock can strand funds for good). This rule checks every lock a
//// payroll run creates, so a signing quorum cannot pay someone off the roster,
//// overpay, back-date a stream, or lock funds under a schedule that can never
//// be claimed.
////
//// The script's own `Data` in the wallet datum is a [`PayrollConfig`]. The
//// wallet admin rewrites it with `UpdatePermissions` (hire, leave, change the
//// cap); a `Spend` must carry it forward unchanged.

use aiken/collection/list
use aiken/crypto.{ScriptHash}
use aiken/interval.{Finite}
use cardano/address.{Credential, Script}
use cardano/assets.{AssetName}
use cardano/transaction.{InlineDatum, Output, Transaction}
use contracts_library/smart_wallet/checks.{sum_at_credential}
use contracts_library/smart_wallet/withdrawal
use contracts_library/vesting/types.{VestedAsset, VestingDatum}

/// The payroll policy of one treasury, stored as this script's `Data` in the
/// wallet datum's `spenders` map. Times are POSIX milliseconds, amounts are
/// lovelace.
pub type PayrollConfig {
  /// Who may be paid. A stream's `beneficiary` must be listed here.
  roster: List<Credential>,
  /// Who may recover what a beneficiary leaves unclaimed after a stream's
  /// `recovery_time`. Every stream's `locker` must be exactly this.
  recovery: Credential,
  /// The most one stream may pay.
  max_per_stream: Int,
  /// The shortest a stream may run (`end_time - start_time`).
  min_duration: Int,
  /// The longest a stream may run. A stream cannot be cancelled early, so this
  /// bounds what a departed contributor can still collect.
  max_duration: Int,
}

/// Whether `data` is a usable [`PayrollConfig`]: a non-empty roster without
/// duplicates, a positive cap, and `0 < min_duration <= max_duration`.
///
/// > [!WARNING]
/// > `data` that is not shaped like a `PayrollConfig` **fails the
/// > transaction** rather than returning `False`.
pub fn config_valid(data: Data) -> Bool {
  expect config: PayrollConfig = data
  and {
    !list.is_empty(config.roster),
    list.unique(config.roster) == config.roster,
    config.max_per_stream > 0,
    config.min_duration > 0,
    config.min_duration <= config.max_duration,
  }
}

/// Whether one output is a well-formed salary stream under `config`, created
/// no later than `deadline` (the transaction's validity upper bound).
///
/// - it carries an **inline** `VestingDatum` and no reference script;
/// - it holds **only** ada, and exactly the amount the schedule protects, so
///   nothing rides along unprotected;
/// - the amount is positive and within `max_per_stream`;
/// - the beneficiary is on the roster and the locker is `config.recovery`;
/// - `deadline <= start_time < end_time < recovery_time`: the stream starts no
///   earlier than this transaction can land (no back-dating into an instant
///   payout) and can always be claimed and, later, recovered;
/// - its duration is within `[min_duration, max_duration]`.
pub fn stream_valid(
  output: Output,
  config: PayrollConfig,
  deadline: Int,
) -> Bool {
  when output.datum is {
    InlineDatum(raw) -> {
      expect datum: VestingDatum = raw
      let amount = assets.lovelace_of(output.value)
      let duration = datum.end_time - datum.start_time
      and {
        output.reference_script == None,
        assets.without_lovelace(output.value) == assets.zero,
        datum.vesting == [
          VestedAsset {
            policy: assets.ada_policy_id,
            name: assets.ada_asset_name,
            total: amount,
          },
        ],
        amount > 0,
        amount <= config.max_per_stream,
        list.has(config.roster, datum.beneficiary),
        datum.locker == config.recovery,
        datum.start_time >= deadline,
        datum.end_time < datum.recovery_time,
        duration >= config.min_duration,
        duration <= config.max_duration,
      }
    }
    _ -> False
  }
}

/// Every stream is valid, and no beneficiary is paid twice in one run. Returns
/// the total lovelace the streams lock, or `None` if any check fails.
pub fn streams_total(
  streams: List<Output>,
  config: PayrollConfig,
  deadline: Int,
) -> Option<Int> {
  do_streams_total(streams, config, deadline, [], 0)
}

fn do_streams_total(
  streams: List<Output>,
  config: PayrollConfig,
  deadline: Int,
  paid: List<Credential>,
  total: Int,
) -> Option<Int> {
  when streams is {
    [] -> Some(total)
    [stream, ..rest] ->
      if stream_valid(stream, config, deadline) {
        expect InlineDatum(raw) = stream.datum
        expect datum: VestingDatum = raw
        if list.has(paid, datum.beneficiary) {
          None
        } else {
          do_streams_total(
            rest,
            config,
            deadline,
            [datum.beneficiary, ..paid],
            total + assets.lovelace_of(stream.value),
          )
        }
      } else {
        None
      }
  }
}

/// The payroll rule, run on every `Spend` of the wallet.
///
/// 1. The script's own `PayrollConfig` is carried forward unchanged.
/// 2. The transaction has a finite validity upper bound (the `deadline`).
/// 3. No script input other than the wallet's is spent, so the streams counted
///    here cannot also be counted by another contract in the same transaction
///    (no double satisfaction).
/// 4. No native token leaves the wallet: payroll moves ada only.
/// 5. Every output at the vesting script is a valid stream, one per
///    beneficiary.
/// 6. The streams lock at least as much ada as leaves the wallet. Whatever
///    leaves the wallet therefore sits in a roster stream; fees and change come
///    from the payer's own inputs.
///
/// "Leaves the wallet" is measured against the NFT-bearing continuation only:
/// value parked in a stray output at the wallet address counts as leaving.
pub fn validate_payroll(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
  own_hash: ScriptHash,
  vesting_script: ScriptHash,
) -> Bool {
  let data_in = withdrawal.own_withdrawal_data_in(
    self,
    wallet,
    wallet_token_name,
    own_hash,
  )
  let data_out = withdrawal.own_withdrawal_data(
    self,
    wallet,
    wallet_token_name,
    own_hash,
  )
  expect config: PayrollConfig = data_in
  expect Finite(deadline) = self.validity_range.upper_bound.bound_type

  let wallet_in = list.foldl(
    self.inputs,
    assets.zero,
    fn(input, acc) {
      if input.output.address.payment_credential == wallet {
        assets.merge(acc, input.output.value)
      } else {
        acc
      }
    },
  )
  let wallet_out = sum_at_credential(self.outputs, wallet, wallet_token_name)
  let outflow = assets.lovelace_of(wallet_in) - assets.lovelace_of(wallet_out)

  let streams = list.filter(
    self.outputs,
    fn(output) { output.address.payment_credential == Script(vesting_script) },
  )

  and {
    data_in == data_out,
    only_wallet_script_inputs(self, wallet),
    assets.without_lovelace(wallet_in) == assets.without_lovelace(wallet_out),
    when streams_total(streams, config, deadline) is {
      Some(total) -> total >= outflow
      None -> False
    },
  }
}

/// Every script-locked input of the transaction belongs to `wallet`.
pub fn only_wallet_script_inputs(self: Transaction, wallet: Credential) -> Bool {
  list.all(
    self.inputs,
    fn(input) {
      when input.output.address.payment_credential is {
        Script(_) -> input.output.address.payment_credential == wallet
        _ -> True
      }
    },
  )
}
