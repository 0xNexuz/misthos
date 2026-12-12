//// Tests for the Misthos payroll rule: the honest payroll run, then every way
//// a signing quorum could try to move treasury funds past it.

use aiken/interval.{Interval}
use cardano/address.{
  Address, Credential, Inline, Script, VerificationKey, from_script,
  from_verification_key,
}
use cardano/assets.{Assets}
use cardano/transaction.{
  DatumHash, InlineDatum, Input, NoDatum, Output, OutputReference, Transaction,
  placeholder,
}
use contracts_library/smart_wallet/types.{WalletDatum} as wallet_types
use contracts_library/vesting/types.{VestedAsset, VestingDatum} as vesting_types
use misthos/payroll.{
  PayrollConfig, config_valid, only_wallet_script_inputs, stream_valid,
  streams_total, validate_payroll,
}

// ------------------------------------------------------------------ fixtures

const own_hash = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const wallet_hash = #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const vesting_hash = #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const other_script = #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd"

const alice = #"a11ce000000000000000000000000000000000000000000000000000"

const bob = #"b0b00000000000000000000000000000000000000000000000000000"

const mallory = #"badbadbadbadbadbadbadbadbadbadbadbadbadbadbadbadbadbadba"

const payer = #"fee00000000000000000000000000000000000000000000000000000"

const recovery_key = #"0ec00000000000000000000000000000000000000000000000000000"

const token_policy = #"70000000000000000000000000000000000000000000000000000000"

const tx_id =
  #"0000000000000000000000000000000000000000000000000000000000000000"

const wallet_token = "wallet"

const ada = 1_000_000

/// The transaction's validity upper bound.
const deadline = 1_000_000

const day = 86_400_000

const wallet: Credential = Script(wallet_hash)

fn config() -> PayrollConfig {
  PayrollConfig {
    roster: [VerificationKey(alice), VerificationKey(bob)],
    recovery: VerificationKey(recovery_key),
    max_per_stream: 500 * ada,
    min_duration: day,
    max_duration: 31 * day,
    claim_window: 7 * day,
  }
}

fn as_data(config: PayrollConfig) -> Data {
  let data: Data = config
  data
}

fn wallet_output(lovelace: Int, extra: Assets, own_data: Data) -> Output {
  Output {
    address: from_script(wallet_hash),
    value: assets.from_lovelace(lovelace)
      |> assets.merge(extra)
      |> assets.add(wallet_hash, wallet_token, 1),
    datum: InlineDatum(
      WalletDatum { spenders: [Pair(own_hash, own_data)], depositors: [] },
    ),
    reference_script: None,
  }
}

fn input(index: Int, output: Output) -> Input {
  Input {
    output_reference: OutputReference {
      transaction_id: tx_id,
      output_index: index,
    },
    output,
  }
}

fn key_output(key: ByteArray, lovelace: Int) -> Output {
  Output {
    address: from_verification_key(key),
    value: assets.from_lovelace(lovelace),
    datum: NoDatum,
    reference_script: None,
  }
}

fn datum_for(beneficiary: ByteArray, amount: Int) -> VestingDatum {
  VestingDatum {
    beneficiary: VerificationKey(beneficiary),
    locker: VerificationKey(recovery_key),
    vesting: [VestedAsset { policy: "", name: "", total: amount }],
    start_time: deadline,
    end_time: deadline + 30 * day,
    recovery_time: deadline + 60 * day,
  }
}

fn stream_with(datum: VestingDatum, value: Assets) -> Output {
  Output {
    address: from_script(vesting_hash),
    value,
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn stream(beneficiary: ByteArray, amount: Int) -> Output {
  stream_with(datum_for(beneficiary, amount), assets.from_lovelace(amount))
}

fn until(upper: Int) -> Interval {
  interval.before(upper)
}

/// A payroll run: the wallet holds `before` ada and keeps `after`; the payer
/// brings 5 ada for fees and gets `change` back.
fn run(
  before: Int,
  after: Int,
  streams: List<Output>,
  change: Int,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      input(0, wallet_output(before, assets.zero, as_data(config()))),
      input(1, key_output(payer, 5 * ada)),
    ],
    outputs: list_concat(
      [wallet_output(after, assets.zero, as_data(config()))],
      list_concat(streams, [key_output(payer, change)]),
    ),
    validity_range: until(deadline),
  }
}

fn list_concat(left: List<a>, right: List<a>) -> List<a> {
  when left is {
    [] -> right
    [x, ..rest] -> [x, ..list_concat(rest, right)]
  }
}

fn check(tx: Transaction) -> Bool {
  validate_payroll(tx, wallet, wallet_token, own_hash, vesting_hash)
}

// ------------------------------------------------------------- honest runs

test pays_one_roster_member() {
  check(run(1_000 * ada, 900 * ada, [stream(alice, 100 * ada)], 4 * ada))
}

test pays_the_whole_roster_in_one_run() {
  check(
    run(
      1_000 * ada,
      700 * ada,
      [stream(alice, 100 * ada), stream(bob, 200 * ada)],
      4 * ada,
    ),
  )
}

test spend_that_moves_nothing_passes() {
  check(run(1_000 * ada, 1_000 * ada, [], 4 * ada))
}

test payer_may_top_up_a_stream_from_own_funds() {
  // 100 ada leave the wallet, the stream locks 102: the extra is the payer's.
  check(run(1_000 * ada, 900 * ada, [stream(alice, 102 * ada)], 2 * ada))
}

// ---------------------------------------------------- funds leaking past it

test fail_plain_payment_to_a_key() fail {
  // 100 ada leave the wallet straight to the payer, no stream at all.
  check(run(1_000 * ada, 900 * ada, [], 104 * ada))
}

test fail_stream_smaller_than_what_leaves() fail {
  // 100 ada leave, only 60 are streamed; 40 ride out in the change.
  check(run(1_000 * ada, 900 * ada, [stream(alice, 60 * ada)], 44 * ada))
}

test fail_stray_output_at_wallet_address_counts_as_leaving() fail {
  // 100 ada "stay" at the wallet address but outside the NFT-bearing UTxO.
  let tx = run(1_000 * ada, 900 * ada, [], 4 * ada)
  let stray = Output {
    address: from_script(wallet_hash),
    value: assets.from_lovelace(100 * ada),
    datum: NoDatum,
    reference_script: None,
  }
  check(Transaction { ..tx, outputs: [stray, ..tx.outputs] })
}

test fail_native_token_leaves_the_wallet() fail {
  let token = assets.from_asset(token_policy, "gov", 10)
  let tx = run(1_000 * ada, 900 * ada, [stream(alice, 100 * ada)], 4 * ada)
  check(
    Transaction {
      ..tx,
      inputs: [
        input(0, wallet_output(1_000 * ada, token, as_data(config()))),
        input(1, key_output(payer, 5 * ada)),
      ],
    },
  )
}

// ------------------------------------------------------------- bad streams

test fail_beneficiary_not_on_roster() fail {
  check(run(1_000 * ada, 900 * ada, [stream(mallory, 100 * ada)], 4 * ada))
}

test fail_stream_over_the_cap() fail {
  check(run(1_000 * ada, 400 * ada, [stream(alice, 600 * ada)], 4 * ada))
}

test fail_same_beneficiary_twice_in_one_run() fail {
  check(
    run(
      1_000 * ada,
      200 * ada,
      [stream(alice, 400 * ada), stream(alice, 400 * ada)],
      4 * ada,
    ),
  )
}

test fail_wrong_locker() fail {
  // The quorum names itself as the party that recovers unclaimed pay.
  let datum = VestingDatum {
    ..datum_for(alice, 100 * ada),
    locker: VerificationKey(mallory),
  }
  check(
    run(
      1_000 * ada,
      900 * ada,
      [stream_with(datum, assets.from_lovelace(100 * ada))],
      4 * ada,
    ),
  )
}

test fail_datum_promises_more_than_is_locked() fail {
  let s = stream_with(
    datum_for(alice, 100 * ada),
    assets.from_lovelace(60 * ada),
  )
  check(run(1_000 * ada, 940 * ada, [s], 4 * ada))
}

test fail_datum_protects_less_than_is_locked() fail {
  // 100 ada locked, the schedule protects 1: 99 are claimable at once.
  let s = stream_with(
    datum_for(alice, 1 * ada),
    assets.from_lovelace(100 * ada),
  )
  check(run(1_000 * ada, 900 * ada, [s], 4 * ada))
}

test fail_backdated_stream_is_an_instant_payout() fail {
  // Starts and ends before the transaction can land: fully vested on arrival.
  let datum = VestingDatum {
    ..datum_for(alice, 100 * ada),
    start_time: deadline - 31 * day,
    end_time: deadline - day,
  }
  check(
    run(
      1_000 * ada,
      900 * ada,
      [stream_with(datum, assets.from_lovelace(100 * ada))],
      4 * ada,
    ),
  )
}

test fail_stream_shorter_than_minimum() fail {
  let datum = VestingDatum {
    ..datum_for(alice, 100 * ada),
    end_time: deadline + 1_000,
  }
  check(
    run(
      1_000 * ada,
      900 * ada,
      [stream_with(datum, assets.from_lovelace(100 * ada))],
      4 * ada,
    ),
  )
}

test fail_stream_longer_than_maximum() fail {
  let datum = VestingDatum {
    ..datum_for(alice, 100 * ada),
    end_time: deadline + 365 * day,
    recovery_time: deadline + 400 * day,
  }
  check(
    run(
      1_000 * ada,
      900 * ada,
      [stream_with(datum, assets.from_lovelace(100 * ada))],
      4 * ada,
    ),
  )
}

test fail_schedule_that_can_never_be_claimed() fail {
  // start >= end is unspendable by the vesting contract: funds locked forever.
  let datum = VestingDatum {
    ..datum_for(alice, 100 * ada),
    start_time: deadline + 30 * day,
    end_time: deadline + 30 * day,
  }
  check(
    run(
      1_000 * ada,
      900 * ada,
      [stream_with(datum, assets.from_lovelace(100 * ada))],
      4 * ada,
    ),
  )
}

test fail_recovery_not_after_end() fail {
  let datum = VestingDatum {
    ..datum_for(alice, 100 * ada),
    recovery_time: deadline + 30 * day,
  }
  check(
    run(
      1_000 * ada,
      900 * ada,
      [stream_with(datum, assets.from_lovelace(100 * ada))],
      4 * ada,
    ),
  )
}

test fail_recovery_inside_the_claim_window() fail {
  // One millisecond short of the window leaves the contributor less time
  // than the policy promises.
  let datum = VestingDatum {
    ..datum_for(alice, 100 * ada),
    recovery_time: deadline + 30 * day + 7 * day - 1,
  }
  check(
    run(
      1_000 * ada,
      900 * ada,
      [stream_with(datum, assets.from_lovelace(100 * ada))],
      4 * ada,
    ),
  )
}

test recovery_exactly_at_the_claim_window_passes() {
  let datum = VestingDatum {
    ..datum_for(alice, 100 * ada),
    recovery_time: deadline + 30 * day + 7 * day,
  }
  check(
    run(
      1_000 * ada,
      900 * ada,
      [stream_with(datum, assets.from_lovelace(100 * ada))],
      4 * ada,
    ),
  )
}

test fail_stream_starting_far_in_the_future() fail {
  // A valid length, but it starts ten years out: funds locked for a decade.
  let datum = VestingDatum {
    ..datum_for(alice, 100 * ada),
    start_time: deadline + 3_650 * day,
    end_time: deadline + 3_680 * day,
    recovery_time: deadline + 3_700 * day,
  }
  check(
    run(
      1_000 * ada,
      900 * ada,
      [stream_with(datum, assets.from_lovelace(100 * ada))],
      4 * ada,
    ),
  )
}

test stream_starting_within_one_maximum_length_passes() {
  let datum = VestingDatum {
    ..datum_for(alice, 100 * ada),
    start_time: deadline + 31 * day,
    end_time: deadline + 61 * day,
    recovery_time: deadline + 70 * day,
  }
  check(
    run(
      1_000 * ada,
      900 * ada,
      [stream_with(datum, assets.from_lovelace(100 * ada))],
      4 * ada,
    ),
  )
}

test fail_stream_with_a_staking_credential() fail {
  // The payer's own stake key on locked pay would earn the payer its rewards.
  let staked =
    Output {
      ..stream(alice, 100 * ada),
      address: Address {
        payment_credential: Script(vesting_hash),
        stake_credential: Some(Inline(VerificationKey(payer))),
      },
    }
  check(run(1_000 * ada, 900 * ada, [staked], 4 * ada))
}

test fail_stream_with_datum_hash() fail {
  let s = Output {
    ..stream(alice, 100 * ada),
    datum: DatumHash(
      #"0000000000000000000000000000000000000000000000000000000000000000",
    ),
  }
  check(run(1_000 * ada, 900 * ada, [s], 4 * ada))
}

test fail_stream_carrying_a_token() fail {
  let s = stream_with(
    datum_for(alice, 100 * ada),
    assets.from_lovelace(100 * ada) |> assets.add(token_policy, "gov", 1),
  )
  check(run(1_000 * ada, 900 * ada, [s], 4 * ada))
}

test fail_stream_carrying_a_reference_script() fail {
  let s = Output {
    ..stream(alice, 100 * ada),
    reference_script: Some(other_script),
  }
  check(run(1_000 * ada, 900 * ada, [s], 4 * ada))
}

// ------------------------------------------------- transaction-level abuse

test fail_no_validity_upper_bound() fail {
  let tx = run(1_000 * ada, 900 * ada, [stream(alice, 100 * ada)], 4 * ada)
  check(Transaction { ..tx, validity_range: interval.everything })
}

test fail_config_rewritten_during_a_spend() fail {
  // The spend tries to slip mallory onto the roster for next time.
  let tampered = PayrollConfig {
    ..config(),
    roster: [VerificationKey(alice), VerificationKey(mallory)],
  }
  let tx = run(1_000 * ada, 900 * ada, [stream(alice, 100 * ada)], 4 * ada)
  expect [_, ..rest] = tx.outputs
  check(
    Transaction {
      ..tx,
      outputs: [
        wallet_output(900 * ada, assets.zero, as_data(tampered)),
        ..rest
      ],
    },
  )
}

test fail_other_script_input_in_the_same_transaction() fail {
  // A second contract spent alongside could count the same streams as its own.
  let tx = run(1_000 * ada, 900 * ada, [stream(alice, 100 * ada)], 4 * ada)
  let foreign = input(
    2,
    Output {
      address: from_script(other_script),
      value: assets.from_lovelace(100 * ada),
      datum: NoDatum,
      reference_script: None,
    },
  )
  check(Transaction { ..tx, inputs: list_concat(tx.inputs, [foreign]) })
}

test fail_not_listed_in_the_wallet() fail {
  // Run against a wallet whose datum does not list this script.
  validate_payroll(
    run(1_000 * ada, 900 * ada, [stream(alice, 100 * ada)], 4 * ada),
    wallet,
    wallet_token,
    other_script,
    vesting_hash,
  )
}

// ------------------------------------------------------------------- units

test stream_valid_accepts_a_good_stream() {
  stream_valid(stream(alice, 100 * ada), config(), deadline)
}

test streams_total_sums_valid_streams() {
  streams_total(
    [stream(alice, 100 * ada), stream(bob, 50 * ada)],
    config(),
    deadline,
  ) == Some(150 * ada)
}

test streams_total_rejects_zero_amount() {
  streams_total([stream(alice, 0)], config(), deadline) == None
}

test only_wallet_script_inputs_ignores_key_inputs() {
  only_wallet_script_inputs(
    run(1_000 * ada, 900 * ada, [stream(alice, 100 * ada)], 4 * ada),
    wallet,
  )
}

test config_valid_accepts_the_fixture() {
  config_valid(as_data(config()))
}

test config_rejects_empty_roster() {
  !config_valid(as_data(PayrollConfig { ..config(), roster: [] }))
}

test config_rejects_duplicate_roster_entries() {
  !config_valid(
    as_data(
      PayrollConfig {
        ..config(),
        roster: [VerificationKey(alice), VerificationKey(alice)],
      },
    ),
  )
}

test config_rejects_zero_cap() {
  !config_valid(as_data(PayrollConfig { ..config(), max_per_stream: 0 }))
}

test config_rejects_min_above_max() {
  !config_valid(as_data(PayrollConfig { ..config(), min_duration: 32 * day }))
}

test config_rejects_zero_min_duration() {
  // A zero-length stream can never be claimed or cancelled.
  !config_valid(as_data(PayrollConfig { ..config(), min_duration: 0 }))
}

test config_rejects_zero_claim_window() {
  !config_valid(as_data(PayrollConfig { ..config(), claim_window: 0 }))
}

test fail_config_of_the_wrong_shape() fail {
  let junk: Data = 0
  config_valid(junk)
}
