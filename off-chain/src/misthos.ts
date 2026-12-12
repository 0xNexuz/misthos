import {
  applyParamsToScript,
  type BuiltTx,
  type Data,
  deserializeAddress,
  deserializeDatum,
  guard,
  mint,
  type IFetcher,
  type ISubmitter,
  mConStr0,
  networkConfig,
  type NetworkInput,
  output,
  type PartEntry,
  type PlutusScript,
  referenceInput,
  resolveScriptHash,
  spend,
  toMeshUtxo,
  TxBuilder,
  type TxWallet,
  type UTxO,
  validity,
} from "@meshsdk/core";
import {
  authorizationParts,
  claimParts,
  type Credential,
  credentialToData,
  invokeWithdrawalScript,
  launchParts,
  registerWithdrawalScript,
  SETTINGS_TOKEN_NAME,
  type SettingsParams,
  settingsScript,
  settingsScriptAddress,
  slotStart,
  smartWalletScript,
  smartWalletScriptAddress,
  vestedQuantity,
  type VestingDatum,
  vestingDatumToData,
  vestingScript,
  vestingScriptAddress,
  walletConfigToData,
  type WalletDatum,
  walletDatumToData,
  walletDepositParts,
  walletMintRedeemer,
  type WalletParams,
  walletSpendRedeemer,
} from "@contracts-library/meshjs";

import { bundledBlueprint } from "./blueprint.generated.js";

// Misthos — payroll streams for a team treasury.
//
// A treasury is a contracts-library `smart_wallet` whose M-of-N signers live in
// a contracts-library `settings` instance. Attached to the wallet is the
// Misthos `payroll_spender` rule (../on-chain/validators/payroll_spender.ak):
// the wallet's funds can leave only as contracts-library `vesting/linear`
// streams to beneficiaries on the roster. Each beneficiary then claims pay as
// it accrues.
//
// This module builds every transaction of that life cycle as Mesh `TxBuilder`
// parts, the same way the library does, and has no Node-only dependencies.

/** Reads chain state and submits. Give the wallet the same provider object. */
export type MisthosProvider = IFetcher & ISubmitter;

/** Asset name of a treasury's identifying NFT: hex "MISTHOS". */
export const TREASURY_TOKEN_NAME = "4d495354484f53";

/** How long a payroll transaction stays valid; streams start when it ends. */
export const PAYROLL_TTL_MS = 180_000;

/**
 * Default claim window of a new treasury: how long after a stream ends its
 * beneficiary can still claim before unclaimed pay may be recovered. The
 * payroll rule enforces the treasury's own value on-chain.
 */
export const DEFAULT_CLAIM_WINDOW_MS = 30 * 86_400_000;

const ADA_LOVELACE = 1_000_000n;

/** Ada a new treasury starts with: covers min-UTxO for a sizeable roster. */
export const OPENING_LOVELACE = 5n * ADA_LOVELACE;

// ------------------------------------------------------------------ config

/**
 * A treasury's payroll policy: the off-chain mirror of `PayrollConfig` in
 * ../on-chain/lib/misthos/payroll.ak. Times in POSIX ms, amounts in lovelace.
 */
export type PayrollConfig = {
  /** Who may be paid. */
  roster: Credential[];
  /** Who may recover what a beneficiary leaves unclaimed. */
  recovery: Credential;
  /** The most one stream may pay. */
  maxPerStream: bigint;
  /** The shortest a stream may run. */
  minDuration: number;
  /** The longest a stream may run, and the furthest ahead one may start. */
  maxDuration: number;
  /** How long after a stream ends before unclaimed pay may be recovered. */
  claimWindow: number;
};

/** `PayrollConfig` as Plutus data: `Constr 0 [roster, recovery, cap, min, max, window]`. */
export function payrollConfigToData(config: PayrollConfig): Data {
  return mConStr0([
    config.roster.map(credentialToData),
    credentialToData(config.recovery),
    config.maxPerStream,
    config.minDuration,
    config.maxDuration,
    config.claimWindow,
  ]);
}

/**
 * Throws unless the config would pass the on-chain `config_valid`, so a
 * treasury is never opened (and its stake deposit paid) with a policy the
 * validator rejects.
 */
export function assertPayrollConfig(config: PayrollConfig): void {
  const keys = config.roster.map((c) => `${c.kind}:${c.hash.toLowerCase()}`);
  if (keys.length === 0) throw new Error("Invalid payroll config: the roster is empty");
  if (new Set(keys).size !== keys.length) {
    throw new Error("Invalid payroll config: the roster lists someone twice");
  }
  if (config.maxPerStream <= 0n) {
    throw new Error("Invalid payroll config: maxPerStream must be positive");
  }
  if (!(config.minDuration > 0 && config.minDuration <= config.maxDuration)) {
    throw new Error("Invalid payroll config: need 0 < minDuration <= maxDuration");
  }
  if (!(config.claimWindow > 0)) {
    throw new Error("Invalid payroll config: claimWindow must be positive");
  }
}

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  list?: PlutusJson[];
  map?: { k: PlutusJson; v: PlutusJson }[];
  int?: number | bigint;
  bytes?: string;
};

function decodeCredential(value: PlutusJson | undefined): Credential {
  const hash = value?.fields?.[0]?.bytes;
  const index = Number(value?.constructor);
  if (hash === undefined || (index !== 0 && index !== 1)) {
    throw new Error("Not a Credential");
  }
  return { kind: index === 0 ? "key" : "script", hash };
}

function decodePayrollConfig(value: PlutusJson | undefined): PayrollConfig {
  const [roster, recovery, max, minDuration, maxDuration, claimWindow] = value?.fields ?? [];
  if (roster?.list === undefined || max?.int === undefined || claimWindow?.int === undefined) {
    throw new Error("The treasury datum does not hold a PayrollConfig");
  }
  return {
    roster: roster.list.map(decodeCredential),
    recovery: decodeCredential(recovery),
    maxPerStream: BigInt(max.int),
    minDuration: Number(minDuration?.int),
    maxDuration: Number(maxDuration?.int),
    claimWindow: Number(claimWindow.int),
  };
}

function decodeVestingDatum(datumCbor: string): VestingDatum {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  const [beneficiary, locker, vesting, start, end, recovery] = json.fields ?? [];
  if (vesting?.list === undefined) throw new Error("Not a VestingDatum");
  return {
    beneficiary: decodeCredential(beneficiary),
    locker: decodeCredential(locker),
    vesting: vesting.list.map((asset) => ({
      policyId: asset.fields?.[0]?.bytes ?? "",
      assetName: asset.fields?.[1]?.bytes ?? "",
      total: BigInt(asset.fields?.[2]?.int ?? 0),
    })),
    startTime: Number(start?.int),
    endTime: Number(end?.int),
    recoveryTime: Number(recovery?.int),
  };
}

// ----------------------------------------------------------------- scripts

/** Whether the on-chain component has been built (`just build`). */
export function hasPayrollBlueprint(): boolean {
  return (
    bundledBlueprint?.validators.some((v) =>
      v.title.endsWith("payroll_spender.withdraw"),
    ) ?? false
  );
}

function payrollSpenderCode(): string {
  const validator = bundledBlueprint?.validators.find((v) =>
    v.title.endsWith("payroll_spender.withdraw"),
  );
  if (!validator) {
    throw new Error(
      "payroll_spender is not in the bundled blueprint: build the on-chain component first (`just build`).",
    );
  }
  return validator.compiledCode;
}

/** Script hash of the contracts-library vesting validator streams are locked at. */
export function vestingScriptHash(): string {
  const script = vestingScript();
  return resolveScriptHash(script.code, script.version);
}

/** The payroll rule, pinned to one treasury wallet. */
export function payrollSpenderScript(walletHash: string): PlutusScript {
  return {
    code: applyParamsToScript(
      payrollSpenderCode(),
      [
        credentialToData({ kind: "script", hash: walletHash }),
        TREASURY_TOKEN_NAME,
        vestingScriptHash(),
      ],
      "Mesh",
    ),
    version: "V3",
  };
}

/**
 * Everything needed to re-derive a treasury: public chain data only (two seed
 * UTxOs and key hashes), so it is safe to commit or share.
 */
export type TreasuryDeployment = {
  /** One-shot seed of the settings instance that holds the signers. */
  settingsSeed: { txHash: string; outputIndex: number };
  /** One-shot seed of the treasury wallet. */
  walletSeed: { txHash: string; outputIndex: number };
  /** Key that may change the signers and the payroll policy. */
  adminKeyHash: string;
};

/** The settings half of a deployment, known after the first transaction. */
export type SignersDeployment = Pick<TreasuryDeployment, "settingsSeed" | "adminKeyHash">;

function signersParams(deployment: SignersDeployment): SettingsParams {
  const admin = { kind: "key", hash: deployment.adminKeyHash } as const;
  return {
    seedUtxo: deployment.settingsSeed,
    proposeAuth: admin,
    applyAuth: admin,
    applyDelay: 0,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
}

/** The scripts, hashes and addresses of a treasury. */
export function treasuryScripts(deployment: TreasuryDeployment, networkId: 0 | 1) {
  const settings = settingsScript(signersParams(deployment));
  const settingsPolicy = resolveScriptHash(settings.code, settings.version);
  const walletParams: WalletParams = {
    seedUtxo: deployment.walletSeed,
    settingsPolicy,
    settingsTokenName: SETTINGS_TOKEN_NAME,
    walletTokenName: TREASURY_TOKEN_NAME,
    admin: { kind: "key", hash: deployment.adminKeyHash },
  };
  const wallet = smartWalletScript(walletParams);
  const walletHash = resolveScriptHash(wallet.code, wallet.version);
  const payroll = payrollSpenderScript(walletHash);
  return {
    settings,
    settingsPolicy,
    settingsAddress: settingsScriptAddress(settings, networkId),
    wallet,
    walletHash,
    walletAddress: smartWalletScriptAddress(wallet, networkId),
    payroll,
    payrollHash: resolveScriptHash(payroll.code, payroll.version),
    vestingHash: vestingScriptHash(),
    vestingAddress: vestingScriptAddress(networkId),
  };
}

// ------------------------------------------------------------------- parts

/** One salary stream of a payroll run. */
export type StreamRequest = {
  /** Who is paid; must be on the roster. */
  beneficiary: Credential;
  /** How much, in lovelace. */
  lovelace: bigint;
  /** How long the pay accrues over, in ms. */
  durationMs: number;
};

export type PayrollRunParams = {
  /** The treasury wallet script. */
  script: PlutusScript;
  /** The treasury's payroll rule. */
  payroll: PlutusScript;
  /** The NFT-bearing treasury UTxO. */
  walletUtxo: UTxO;
  /** Reference input holding the signers (`WalletConfig`). */
  settingsUtxo: UTxO;
  /** The treasury datum, carried forward unchanged. */
  datum: WalletDatum;
  /** The streams to open, already resolved to vesting datums. */
  streams: VestingDatum[];
  /** Member key hashes satisfying the M-of-N floor. */
  signers: string[];
  /** POSIX ms the transaction is valid until; every stream starts here or later. */
  validUntil: number;
  networkId: 0 | 1;
};

/** Total lovelace a stream locks: its single ada entry. */
function streamLovelace(datum: VestingDatum): bigint {
  const [asset] = datum.vesting;
  if (datum.vesting.length !== 1 || !asset || asset.policyId !== "" || asset.assetName !== "") {
    throw new Error("A payroll stream locks ada only");
  }
  return asset.total;
}

/**
 * A payroll run: spend the treasury, open one vesting stream per beneficiary,
 * and return the rest to the treasury. The library's `walletSpendParts` pays a
 * single plain output, so the run is composed from the same building blocks.
 */
export function payrollRunParts(p: PayrollRunParams): PartEntry[] {
  const total = p.streams.reduce((sum, s) => sum + streamLovelace(s), 0n);
  const remaining = p.walletUtxo.output.amount.map((asset) =>
    asset.unit === "lovelace"
      ? { ...asset, quantity: (BigInt(asset.quantity) - total).toString() }
      : { ...asset },
  );
  const left = BigInt(remaining.find((a) => a.unit === "lovelace")?.quantity ?? "0");
  if (left < 2n * ADA_LOVELACE) {
    throw new Error(
      `The treasury holds too little for this run: it would be left with ${left} lovelace`,
    );
  }

  return [
    p.signers.map((keyHash) => guard.pubKey({ keyHash })),
    invokeWithdrawalScript(p.payroll),
    validity({ until: p.validUntil }),
    spend.plutus({
      utxo: p.walletUtxo,
      script: p.script,
      redeemer: { data: walletSpendRedeemer() },
    }),
    referenceInput({ utxo: p.settingsUtxo }),
    p.streams.map((stream) =>
      output({
        address: vestingScriptAddress(p.networkId),
        value: { lovelace: streamLovelace(stream) },
        datum: { type: "inline", data: vestingDatumToData(stream) },
      }),
    ),
    output({
      address: p.walletUtxo.output.address,
      value: remaining,
      datum: { type: "inline", data: walletDatumToData(p.datum) },
    }),
  ];
}

// ---------------------------------------------------------------- treasury

export type MisthosInput = {
  provider: MisthosProvider;
  /** The wallet that pays and signs. */
  wallet: TxWallet;
  /** "preview", "preprod", "mainnet", or a devnet's `customNetwork(...)`. */
  network: NetworkInput;
};

/** The payment key hash behind an address. */
export function paymentKeyHash(address: string): string {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error("The address has no payment key");
  return pubKeyHash;
}

function networkIdOf(network: NetworkInput): 0 | 1 {
  return networkConfig(network).networkId === 1 ? 1 : 0;
}

/** The chain's "now": the latest block's time (POSIX ms). */
async function chainNow(fetcher: IFetcher): Promise<number> {
  const block = await fetcher.get("blocks/latest");
  return Number(block.time) * 1000;
}

/**
 * Step 1 of opening a treasury: launch the settings instance that holds its
 * signers (`members`, of whom `threshold` must sign every payroll run). The
 * payer's key becomes the admin. Returns the UNSIGNED transaction and the
 * half-deployment to pass to `openTreasury` once it is confirmed.
 */
export async function launchSigners(
  input: MisthosInput & { members: string[]; threshold: number },
): Promise<{ built: BuiltTx; signers: SignersDeployment }> {
  if (!(input.threshold > 0 && input.threshold <= new Set(input.members).size)) {
    throw new Error("Invalid signers: need 0 < threshold <= number of distinct members");
  }
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  const { utxos, changeAddress } = await builder.readPayer(input.wallet);
  const seed = utxos[0];
  if (seed === undefined) throw new Error("No UTxOs found in wallet");

  const signers: SignersDeployment = {
    settingsSeed: { txHash: seed.txHash, outputIndex: seed.outputIndex },
    adminKeyHash: paymentKeyHash(changeAddress),
  };
  const parts = launchParts({
    script: settingsScript(signersParams(signers)),
    seedUtxo: toMeshUtxo(seed),
    datum: {
      current: walletConfigToData({ members: input.members, threshold: input.threshold }),
      next: null,
      nextApply: null,
    },
    applyAuth: { kind: "key", hash: signers.adminKeyHash },
    networkId: networkIdOf(input.network),
  });
  const built = await builder.build(parts, { payer: input.wallet });
  return { built, signers };
}

/**
 * Step 2 of opening a treasury: mint the wallet with the payroll rule attached
 * and `config` as its policy. Must be paid by the admin (the payer of
 * `launchSigners`). Returns the UNSIGNED transaction and the full deployment.
 */
export async function openTreasury(
  input: MisthosInput & { signers: SignersDeployment; config: PayrollConfig },
): Promise<{ built: BuiltTx; deployment: TreasuryDeployment }> {
  assertPayrollConfig(input.config);
  const networkId = networkIdOf(input.network);
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  const { utxos, changeAddress } = await builder.readPayer(input.wallet);
  if (paymentKeyHash(changeAddress) !== input.signers.adminKeyHash) {
    throw new Error("Only the admin (the wallet that launched the signers) can open the treasury");
  }
  const seed = utxos[0];
  if (seed === undefined) throw new Error("No UTxOs found in wallet");

  const deployment: TreasuryDeployment = {
    ...input.signers,
    walletSeed: { txHash: seed.txHash, outputIndex: seed.outputIndex },
  };
  const scripts = treasuryScripts(deployment, networkId);
  // The library's `walletMintParts` fixes the new wallet at 1.5 ada, which is
  // below min-UTxO once the datum carries a roster, so the same transaction is
  // composed here with a larger opening balance.
  const WALLET_OUTPUT = "wallet";
  const admin = { kind: "key", hash: deployment.adminKeyHash } as const;
  const parts: PartEntry[] = [
    authorizationParts(admin, undefined),
    registerWithdrawalScript(scripts.payroll),
    mint.plutus({
      script: scripts.wallet,
      redeemer: { data: (tx) => walletMintRedeemer(tx.output(WALLET_OUTPUT)) },
      assets: { [TREASURY_TOKEN_NAME]: 1n },
    }),
    spend.pubKey({ utxo: toMeshUtxo(seed) }),
    output({
      label: WALLET_OUTPUT,
      address: scripts.walletAddress,
      value: {
        lovelace: OPENING_LOVELACE,
        [scripts.walletHash + TREASURY_TOKEN_NAME]: 1n,
      },
      datum: {
        type: "inline",
        data: walletDatumToData({
          spenders: [
            { scriptHash: scripts.payrollHash, data: payrollConfigToData(input.config) },
          ],
          depositors: [],
        }),
      },
    }),
  ];
  const built = await builder.build(parts, { payer: input.wallet });
  return { built, deployment };
}

/** A salary stream on chain. */
export type Stream = {
  utxo: UTxO;
  datum: VestingDatum;
  /** Lovelace still locked. */
  locked: bigint;
  /** Lovelace claimable at `asOf`. */
  claimable: bigint;
};

/** An opened treasury: read it, fund it, run payroll, claim streams. */
export class Treasury {
  readonly deployment: TreasuryDeployment;
  readonly scripts: ReturnType<typeof treasuryScripts>;
  readonly networkId: 0 | 1;
  private readonly input: MisthosInput;
  private readonly builder: TxBuilder;

  constructor(input: MisthosInput & { deployment: TreasuryDeployment }) {
    this.input = input;
    this.deployment = input.deployment;
    this.networkId = networkIdOf(input.network);
    this.scripts = treasuryScripts(input.deployment, this.networkId);
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
  }

  /** The NFT-bearing treasury UTxO, its datum and its payroll policy. */
  async fetch(): Promise<{
    utxo: UTxO;
    datum: WalletDatum;
    config: PayrollConfig;
    lovelace: bigint;
  }> {
    const unit = this.scripts.walletHash + TREASURY_TOKEN_NAME;
    const utxos = await this.input.provider.fetchAddressUTxOs(this.scripts.walletAddress);
    const utxo = utxos.find((u) => u.output.amount.some((a) => a.unit === unit));
    if (utxo === undefined || utxo.output.plutusData === undefined) {
      throw new Error(`Treasury not found at ${this.scripts.walletAddress}`);
    }
    const json = deserializeDatum<PlutusJson>(utxo.output.plutusData);
    const entry = json.fields?.[0]?.map?.find((p) => p.k.bytes === this.scripts.payrollHash);
    if (entry === undefined) {
      throw new Error("The treasury does not list the Misthos payroll rule");
    }
    const config = decodePayrollConfig(entry.v);
    return {
      utxo,
      config,
      datum: {
        spenders: [
          { scriptHash: this.scripts.payrollHash, data: payrollConfigToData(config) },
        ],
        depositors: [],
      },
      lovelace: BigInt(utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"),
    };
  }

  /** The settings UTxO that holds the signers. */
  async fetchSigners(): Promise<UTxO> {
    const unit = this.scripts.settingsPolicy + SETTINGS_TOKEN_NAME;
    const utxos = await this.input.provider.fetchAddressUTxOs(this.scripts.settingsAddress);
    const utxo = utxos.find((u) => u.output.amount.some((a) => a.unit === unit));
    if (utxo === undefined) throw new Error("The treasury's signers (settings UTxO) were not found");
    return utxo;
  }

  /** The treasury's signers: who must sign a payroll run, and how many of them. */
  async fetchSignersConfig(): Promise<{ members: string[]; threshold: number }> {
    const utxo = await this.fetchSigners();
    if (utxo.output.plutusData === undefined) throw new Error("The signers UTxO has no datum");
    // SettingsDatum { current: WalletConfig { members, threshold }, .. }
    const datum = deserializeDatum<PlutusJson>(utxo.output.plutusData);
    const [members, threshold] = datum.fields?.[0]?.fields ?? [];
    if (members?.list === undefined || threshold?.int === undefined) {
      throw new Error("The signers UTxO does not hold a WalletConfig");
    }
    return {
      members: members.list.map((m) => m.bytes ?? ""),
      threshold: Number(threshold.int),
    };
  }

  /** Build the UNSIGNED transaction that adds `lovelace` to the treasury. Anyone may fund it. */
  async deposit(lovelace: bigint): Promise<BuiltTx> {
    const { utxo, datum } = await this.fetch();
    const parts = walletDepositParts({
      script: this.scripts.wallet,
      walletUtxo: utxo,
      datum,
      deposit: [{ unit: "lovelace", quantity: lovelace.toString() }],
      depositorScripts: [],
    });
    return this.builder.build(parts, { payer: this.input.wallet });
  }

  /**
   * Build the UNSIGNED payroll run: one stream per request, each starting when
   * the transaction's validity ends and accruing over its `durationMs`.
   * `signers` are the member key hashes that will sign (at least the
   * threshold); sign with `built.sign({ signers: [walletA, walletB] })`.
   * `ttlMs` shortens the validity window (default 3 minutes) where blocks are
   * fast, such as a local devnet.
   */
  async runPayroll(
    requests: StreamRequest[],
    signers: string[],
    options: { now?: number; recoveryDelayMs?: number; ttlMs?: number } = {},
  ): Promise<{ built: BuiltTx; streams: VestingDatum[] }> {
    const { utxo, datum, config } = await this.fetch();
    const settingsUtxo = await this.fetchSigners();
    const now = options.now ?? (await chainNow(this.input.provider));
    const validUntil = slotStart(this.builder, now + (options.ttlMs ?? PAYROLL_TTL_MS));
    // Unclaimed pay becomes recoverable one claim window after a stream ends.
    // The rule rejects anything shorter; `recoveryDelayMs` may only lengthen it.
    const recoveryDelay = options.recoveryDelayMs ?? config.claimWindow;

    const streams: VestingDatum[] = requests.map((request) => ({
      beneficiary: request.beneficiary,
      locker: config.recovery,
      vesting: [{ policyId: "", assetName: "", total: request.lovelace }],
      startTime: validUntil,
      endTime: validUntil + request.durationMs,
      recoveryTime: validUntil + request.durationMs + recoveryDelay,
    }));

    const parts = payrollRunParts({
      script: this.scripts.wallet,
      payroll: this.scripts.payroll,
      walletUtxo: utxo,
      settingsUtxo,
      datum,
      streams,
      signers,
      validUntil,
      networkId: this.networkId,
    });
    const built = await this.builder.build(parts, { payer: this.input.wallet });
    return { built, streams };
  }

  /** Every open stream that pays `beneficiary`, with what is claimable at `asOf`. */
  async streamsOf(beneficiary: Credential, asOf?: number): Promise<Stream[]> {
    const now = asOf ?? (await chainNow(this.input.provider));
    const utxos = await this.input.provider.fetchAddressUTxOs(this.scripts.vestingAddress);
    const streams: Stream[] = [];
    for (const utxo of utxos) {
      if (utxo.output.plutusData === undefined) continue;
      let datum: VestingDatum;
      try {
        datum = decodeVestingDatum(utxo.output.plutusData);
      } catch {
        continue;
      }
      if (
        datum.beneficiary.kind !== beneficiary.kind ||
        datum.beneficiary.hash !== beneficiary.hash ||
        datum.vesting.length !== 1
      ) {
        continue;
      }
      const total = datum.vesting[0]!.total;
      const locked = BigInt(
        utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0",
      );
      const stillOwed = total - vestedQuantity(total, datum.startTime, datum.endTime, now);
      streams.push({
        utxo,
        datum,
        locked,
        claimable: locked > stillOwed ? locked - stillOwed : 0n,
      });
    }
    return streams;
  }

  /**
   * Build the UNSIGNED claim of a stream by its beneficiary (the payer): takes
   * what has accrued by `now` and leaves the rest streaming.
   */
  async claim(stream: Pick<Stream, "utxo" | "datum">, now?: number): Promise<BuiltTx> {
    const validFrom = now ?? (await chainNow(this.input.provider));
    const parts = claimParts({
      vestingUtxo: stream.utxo,
      datum: stream.datum,
      validFrom,
    });
    return this.builder.build(parts, { payer: this.input.wallet });
  }
}
