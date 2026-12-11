//// Misthos payroll spender — a delegated withdraw-0 script for a
//// contracts-library `smart_wallet`.
////
//// Listed in a wallet's `spenders` map, it lets the wallet's funds leave only
//// as `vesting/linear` salary streams to the roster in its own
//// `PayrollConfig`. See `lib/misthos/payroll.ak` for the rule.

use aiken/crypto.{ScriptHash}
use cardano/address.{Credential, Script}
use cardano/assets.{AssetName}
use cardano/certificate.{Certificate}
use cardano/transaction.{Transaction}
use contracts_library/smart_wallet/withdrawal
use misthos/payroll

validator payroll_spender(
  wallet: Credential,
  wallet_token_name: AssetName,
  vesting_script: ScriptHash,
) {
  // Registered when the admin adds the script to a wallet (its initial
  // PayrollConfig must be valid); unregistered only when it leaves the wallet.
  publish(_redeemer: Data, certificate: Certificate, self: Transaction) {
    withdrawal.reference_publish(
      certificate,
      self,
      wallet,
      wallet_token_name,
      withdrawal.Spender,
      payroll.config_valid,
    )
  }

  // Invoked (withdraw-0) on every `Spend` of the wallet.
  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    expect Script(own_hash) = account
    payroll.validate_payroll(
      self,
      wallet,
      wallet_token_name,
      own_hash,
      vesting_script,
    )
  }

  else(_) {
    fail
  }
}
