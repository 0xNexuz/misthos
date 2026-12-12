import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { serializeRewardAddress } from "@meshsdk/core";

import {
  DEFAULT_CLAIM_WINDOW_MS,
  hasPayrollBlueprint,
  launchSigners,
  type MisthosInput,
  openTreasury,
  paymentKeyHash,
  type PayrollConfig,
  Treasury,
  type TreasuryDeployment,
} from "./misthos.js";
import {
  createWalletFromEnv,
  loadEnv,
  resolveNetwork,
  topupOnDevnet,
  waitForTx,
} from "./node.js";

// Misthos from the command line: open a treasury, fund it, run payroll, claim.
// The same code path drives a local devnet (INDEXER_URL in ../.env) and a
// public network through Demeter (DEMETER_API_KEY + MNEMONIC in .env.local).
//
//   npx tsx src/misthos-cli.ts open <payee>[,<payee>...] [maxAda] [maxDays]
//   npx tsx src/misthos-cli.ts status
//   npx tsx src/misthos-cli.ts deposit <ada>
//   npx tsx src/misthos-cli.ts pay <payee> <ada> <minutes>
//   npx tsx src/misthos-cli.ts streams [payee]
//   npx tsx src/misthos-cli.ts claim
//
// A <payee> is a bech32 address or a 56-hex payment key hash. `open` makes the
// wallet in MNEMONIC both the admin and the single signer (1-of-1); the
// library API (`launchSigners`) takes any M-of-N.

/** Where the treasury deployment is persisted: public chain data, safe to commit. */
const TREASURY_FILE = "treasury.json";

const ADA = 1_000_000n;
const MINUTE = 60_000;
const DAY = 86_400_000;

function loadTreasury(): TreasuryDeployment {
  if (!existsSync(TREASURY_FILE)) {
    throw new Error(`No treasury yet (${TREASURY_FILE} missing). Open one first: just open <payee>`);
  }
  return JSON.parse(readFileSync(TREASURY_FILE, "utf-8")) as TreasuryDeployment;
}

function keyHashOf(payee: string): string {
  if (/^[0-9a-fA-F]{56}$/.test(payee)) return payee.toLowerCase();
  return paymentKeyHash(payee);
}

function ada(lovelace: bigint): string {
  const whole = lovelace / ADA;
  const fraction = (lovelace % ADA).toString().padStart(6, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : `${whole}`;
}

function parseAda(value: string | undefined, name: string): bigint {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number of ada`);
  return BigInt(Math.round(n * 1_000_000));
}

async function connect() {
  if (!hasPayrollBlueprint()) {
    throw new Error("No blueprint bundled. Build first: just build");
  }
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(
      `Missing required configuration: ${env.missing.join(", ")}. See off-chain/.env.example.`,
    );
  }
  const { wallet, provider } = await createWalletFromEnv(env.env);
  const network = await resolveNetwork(env.env, provider);
  const address = await wallet.getChangeAddress();
  const input: MisthosInput = { provider, wallet, network };
  return { env: env.env, provider, wallet, network, address, input };
}

type Connection = Awaited<ReturnType<typeof connect>>;

/** Sign with the wallet, submit, and wait until the indexer lists it at `seenAt`. */
async function send(
  c: Connection,
  built: Awaited<ReturnType<Treasury["deposit"]>>,
  seenAt: string[],
): Promise<string> {
  await built.sign();
  await built.submit();
  for (const address of seenAt) await waitForTx(c.provider, built.txHash, address);
  return built.txHash;
}

function printScripts(treasury: Treasury): void {
  const s = treasury.scripts;
  console.log("Treasury (smart wallet)");
  console.log(`  address:       ${s.walletAddress}`);
  console.log(`  policy id:     ${s.walletHash}`);
  console.log("Signers (settings)");
  console.log(`  address:       ${s.settingsAddress}`);
  console.log(`  policy id:     ${s.settingsPolicy}`);
  console.log("Payroll rule (payroll_spender, withdraw-0)");
  console.log(`  script hash:   ${s.payrollHash}`);
  console.log(
    `  reward address: ${serializeRewardAddress(s.payrollHash, true, treasury.networkId)}`,
  );
  console.log("Streams (vesting)");
  console.log(`  address:       ${s.vestingAddress}`);
  console.log(`  script hash:   ${s.vestingHash}`);
}

async function open(payees: string, maxAda?: string, maxDays?: string): Promise<void> {
  const c = await connect();
  if (existsSync(TREASURY_FILE)) {
    throw new Error(`${TREASURY_FILE} already exists. Move it away to open another treasury.`);
  }
  if (await topupOnDevnet(c.provider, c.address, "10000")) {
    await topupOnDevnet(c.provider, c.address, "10");
    console.log(`Funded ${c.address.slice(0, 20)}… from the devnet faucet.`);
    for (let i = 0; i < 60 && (await c.provider.fetchAddressUTxOs(c.address)).length < 2; i++) {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  const me = paymentKeyHash(c.address);
  const config: PayrollConfig = {
    roster: payees.split(",").map((p) => ({ kind: "key", hash: keyHashOf(p.trim()) })),
    recovery: { kind: "key", hash: me },
    maxPerStream: parseAda(maxAda ?? "1000", "maxAda"),
    minDuration: MINUTE,
    maxDuration: Math.round(Number(maxDays ?? "31") * DAY),
    claimWindow: DEFAULT_CLAIM_WINDOW_MS,
  };

  console.log("Launching the signers (1-of-1: this wallet) ...");
  const launch = await launchSigners({ ...c.input, members: [me], threshold: 1 });
  console.log(`  tx ${await send(c, launch.built, [c.address])}`);

  console.log("Opening the treasury with the payroll rule ...");
  const opened = await openTreasury({ ...c.input, signers: launch.signers, config });
  const treasury = new Treasury({ ...c.input, deployment: opened.deployment });
  console.log(`  tx ${await send(c, opened.built, [c.address, treasury.scripts.walletAddress])}`);

  writeFileSync(TREASURY_FILE, `${JSON.stringify(opened.deployment, null, 2)}\n`);
  console.log(`Saved ${TREASURY_FILE}.\n`);
  printScripts(treasury);
}

async function status(): Promise<void> {
  const c = await connect();
  const treasury = new Treasury({ ...c.input, deployment: loadTreasury() });
  printScripts(treasury);
  const { lovelace, config } = await treasury.fetch();
  console.log("");
  console.log(`Balance:        ${ada(lovelace)} ada`);
  console.log(`Cap per stream: ${ada(config.maxPerStream)} ada`);
  console.log(
    `Stream length:  ${config.minDuration / MINUTE} min to ${config.maxDuration / DAY} days`,
  );
  console.log(`Claim window:   ${config.claimWindow / DAY} days after a stream ends`);
  console.log("Roster:");
  for (const payee of config.roster) console.log(`  ${payee.kind} ${payee.hash}`);
}

async function deposit(amount: string): Promise<void> {
  const c = await connect();
  const treasury = new Treasury({ ...c.input, deployment: loadTreasury() });
  const built = await treasury.deposit(parseAda(amount, "amount"));
  console.log(`Deposited. tx ${await send(c, built, [c.address, treasury.scripts.walletAddress])}`);
  console.log(`Balance: ${ada((await treasury.fetch()).lovelace)} ada`);
}

async function pay(payee: string, amount: string, minutes: string): Promise<void> {
  const c = await connect();
  const treasury = new Treasury({ ...c.input, deployment: loadTreasury() });
  const durationMs = Math.round(Number(minutes) * MINUTE);
  if (!(durationMs > 0)) throw new Error("minutes must be a positive number");
  const { built, streams } = await treasury.runPayroll(
    [
      {
        beneficiary: { kind: "key", hash: keyHashOf(payee) },
        lovelace: parseAda(amount, "amount"),
        durationMs,
      },
    ],
    [paymentKeyHash(c.address)],
  );
  const tx = await send(c, built, [
    c.address,
    treasury.scripts.walletAddress,
    treasury.scripts.vestingAddress,
  ]);
  const stream = streams[0]!;
  console.log(`Stream opened. tx ${tx}`);
  console.log(`  starts ${new Date(stream.startTime).toISOString()}`);
  console.log(`  ends   ${new Date(stream.endTime).toISOString()}`);
}

async function streams(payee?: string): Promise<void> {
  const c = await connect();
  const treasury = new Treasury({ ...c.input, deployment: loadTreasury() });
  const hash = keyHashOf(payee ?? c.address);
  const open = await treasury.streamsOf({ kind: "key", hash });
  if (open.length === 0) {
    console.log(`No open streams for ${hash}.`);
    return;
  }
  for (const s of open) {
    console.log(`${s.utxo.input.txHash}#${s.utxo.input.outputIndex}`);
    console.log(`  locked ${ada(s.locked)} ada, claimable now ${ada(s.claimable)} ada`);
    console.log(
      `  ${new Date(s.datum.startTime).toISOString()} → ${new Date(s.datum.endTime).toISOString()}`,
    );
  }
}

async function claim(): Promise<void> {
  const c = await connect();
  const treasury = new Treasury({ ...c.input, deployment: loadTreasury() });
  const mine = await treasury.streamsOf({ kind: "key", hash: paymentKeyHash(c.address) });
  const ready = mine.filter((s) => s.claimable > 0n);
  if (ready.length === 0) {
    console.log("Nothing to claim yet.");
    return;
  }
  for (const stream of ready) {
    const built = await treasury.claim(stream);
    console.log(`Claimed ${ada(stream.claimable)} ada. tx ${await send(c, built, [c.address])}`);
  }
}

function usage(): void {
  console.log("Misthos commands (run from the project root):");
  console.log("  just open <payee>[,<payee>...] [maxAda] [maxDays]   open a treasury");
  console.log("  just status                                         balance, policy, addresses");
  console.log("  just deposit <ada>                                  fund the treasury");
  console.log("  just pay <payee> <ada> <minutes>                    open a salary stream");
  console.log("  just streams [payee]                                list open streams");
  console.log("  just claim                                          claim what has accrued");
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case "open":
      if (!args[0]) throw new Error("usage: open <payee>[,<payee>...] [maxAda] [maxDays]");
      return open(args[0], args[1], args[2]);
    case "status":
      return status();
    case "deposit":
      return deposit(args[0] ?? "");
    case "pay":
      if (args.length < 3) throw new Error("usage: pay <payee> <ada> <minutes>");
      return pay(args[0]!, args[1]!, args[2]!);
    case "streams":
      return streams(args[0]);
    case "claim":
      return claim();
    default:
      return usage();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
