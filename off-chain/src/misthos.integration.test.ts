import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { type BuiltTx, MeshWallet, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  hasPayrollBlueprint,
  launchSigners,
  openTreasury,
  paymentKeyHash,
  type PayrollConfig,
  Treasury,
} from "./misthos.js";
import { resolveNetwork, waitForTx, waitUntil } from "./node.js";

// End-to-end test of the Misthos life cycle against a real local devnet (Yaci
// DevKit): open a treasury with 2-of-2 signers and the payroll rule, fund it,
// show that the rule rejects every payout that is not a roster stream, run a
// payroll, and let the beneficiary claim.
//
// Gated like the scaffold's integration test: it runs only when a devnet is
// live (INDEXER_URL) and the on-chain blueprint has been built; otherwise it
// skips so `just test` stays green without a devnet.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasPayrollBlueprint();

const ADA = 1_000_000n;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

(canRun ? describe : describe.skip)("Misthos payroll on a Yaci devnet", () => {
  it("pays the roster as streams and nothing else", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);

    const newWallet = async () => {
      const brewed = MeshWallet.brew();
      const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
      const wallet = new MeshWallet({
        networkId: 0,
        fetcher: provider,
        submitter: provider,
        key: { type: "mnemonic", words },
      });
      await wallet.init();
      const address = await wallet.getChangeAddress();
      return { wallet, address, keyHash: paymentKeyHash(address), words };
    };

    // The faucet rejects a topup while its previous one is unconfirmed, so
    // retry each until it is accepted.
    const topup = async (address: string, ada: string) => {
      for (let i = 0; ; i++) {
        try {
          await provider.addressTopup(address, ada);
          return;
        } catch (err) {
          if (i >= 30) throw err;
          await wait(2000);
        }
      }
    };
    const funded = async (address: string, count: number) => {
      for (let i = 0; i < 90; i++) {
        if ((await provider.fetchAddressUTxOs(address)).length >= count) return;
        await wait(1000);
      }
      throw new Error("the faucet funds did not arrive");
    };

    // Sign, submit, and wait until the indexer shows the transaction at every
    // address in `seenAt`. The next transaction is built from those addresses'
    // UTxOs, and an indexer that lags behind the node would hand it inputs
    // this one already spent.
    const send = async (built: BuiltTx, seenAt: string[], signers?: MeshWallet[]) => {
      await built.sign(signers ? { signers, partial: false } : undefined);
      await built.submit();
      for (const address of seenAt) await waitForTx(provider, built.txHash, address);
      return built.txHash;
    };

    // Admin (also signer A), signer B, a contributor, and an outsider.
    const admin = await newWallet();
    const memberB = await newWallet();
    const alice = await newWallet();
    const mallory = await newWallet();

    await topup(admin.address, "10"); // collateral
    await topup(admin.address, "10000");
    await topup(admin.address, "10000");
    await topup(alice.address, "10"); // collateral
    await topup(alice.address, "50");
    await funded(admin.address, 3);
    await funded(alice.address, 2);

    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: admin.words,
      },
      provider,
    );
    const asAdmin = { provider, wallet: admin.wallet, network };

    // 1. Signers: 2-of-2.
    const launch = await launchSigners({
      ...asAdmin,
      members: [admin.keyHash, memberB.keyHash],
      threshold: 2,
    });
    await send(launch.built, [admin.address]);

    // 2. Treasury with the payroll rule: alice is the whole roster.
    const config: PayrollConfig = {
      roster: [{ kind: "key", hash: alice.keyHash }],
      recovery: { kind: "key", hash: admin.keyHash },
      maxPerStream: 500n * ADA,
      minDuration: 10_000,
      maxDuration: 600_000,
      claimWindow: 60_000,
    };
    const opened = await openTreasury({ ...asAdmin, signers: launch.signers, config });
    const treasury = new Treasury({ ...asAdmin, deployment: opened.deployment });
    const { walletAddress, vestingAddress } = treasury.scripts;
    await send(opened.built, [admin.address, walletAddress]);
    expect((await treasury.fetch()).config).toEqual(config);

    // 3. Fund it.
    await send(await treasury.deposit(1_000n * ADA), [admin.address, walletAddress]);
    const fundedState = await treasury.fetch();
    expect(fundedState.lovelace).toBeGreaterThanOrEqual(1_000n * ADA);

    const both = [admin.keyHash, memberB.keyHash];
    const toAlice = { kind: "key", hash: alice.keyHash } as const;

    // 4. The rule rejects what it should. a-c fail in the payroll rule (run as
    //    a withdrawal), d in the wallet's own M-of-N check (its spend).
    //    a) someone off the roster
    await expect(
      treasury.runPayroll(
        [{ beneficiary: { kind: "key", hash: mallory.keyHash }, lovelace: 100n * ADA, durationMs: 20_000 }],
        both,
      ),
    ).rejects.toThrow(/withdrawal: script evaluation failed/);
    //    b) more than the cap
    await expect(
      treasury.runPayroll([{ beneficiary: toAlice, lovelace: 600n * ADA, durationMs: 20_000 }], both),
    ).rejects.toThrow(/withdrawal: script evaluation failed/);
    //    c) a stream shorter than the minimum (an instant payout in disguise)
    await expect(
      treasury.runPayroll([{ beneficiary: toAlice, lovelace: 100n * ADA, durationMs: 1_000 }], both),
    ).rejects.toThrow(/withdrawal: script evaluation failed/);
    //    d) one signer where two are required
    await expect(
      treasury.runPayroll(
        [{ beneficiary: toAlice, lovelace: 100n * ADA, durationMs: 20_000 }],
        [admin.keyHash],
      ),
    ).rejects.toThrow(/spend: script evaluation failed/);

    //    (e) unclaimed pay recoverable before the claim window has passed
    await expect(
      treasury.runPayroll(
        [{ beneficiary: toAlice, lovelace: 100n * ADA, durationMs: 20_000 }],
        both,
        { recoveryDelayMs: 1_000 },
      ),
    ).rejects.toThrow(/withdrawal: script evaluation failed/);

    // 5. An honest payroll run: 100 ADA to alice over 20 s, signed by both.
    const run = await treasury.runPayroll(
      [{ beneficiary: toAlice, lovelace: 100n * ADA, durationMs: 20_000 }],
      both,
      { ttlMs: 30_000 },
    );
    await send(run.built, [admin.address, walletAddress, vestingAddress], [admin.wallet, memberB.wallet]);
    expect((await treasury.fetch()).lovelace).toBe(fundedState.lovelace - 100n * ADA);

    const asAlice = new Treasury({
      provider,
      wallet: alice.wallet,
      network,
      deployment: opened.deployment,
    });
    const [stream] = await asAlice.streamsOf(toAlice);
    expect(stream, "the run should open a stream for alice").toBeDefined();
    expect(stream!.locked).toBe(100n * ADA);
    expect(stream!.datum).toEqual(run.streams[0]);

    // 6. Before the stream starts nothing can be taken out of it.
    expect(stream!.claimable).toBe(0n);

    // 7. Once it has fully accrued, alice claims all of it.
    await waitUntil(provider, stream!.datum.endTime + 2_000);
    const before = (await provider.fetchAddressUTxOs(alice.address)).reduce(
      (sum, u) => sum + BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"),
      0n,
    );
    await send(await asAlice.claim(stream!), [alice.address]);
    const after = (await provider.fetchAddressUTxOs(alice.address)).reduce(
      (sum, u) => sum + BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"),
      0n,
    );
    expect(after - before).toBeGreaterThan(99n * ADA); // 100 ADA minus the fee
    expect(await asAlice.streamsOf(toAlice)).toHaveLength(0);
  }, 900_000);
});
