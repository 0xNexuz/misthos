import {
  BlockfrostProvider,
  type BuiltTx,
  customNetwork,
  MeshWallet,
  type NetworkInput,
  type TxWallet,
  YaciProvider,
} from "@meshsdk/core";
import { paymentKeyHash, type TreasuryDeployment } from "@misthos";

// How the UI reaches the chain and a wallet. The connection is decided by the
// project's configuration, read by vite.config.ts and injected at start-up:
//   • a local devnet is running (INDEXER_URL in ../.env) → the devnet, with
//     built-in test wallets funded from its faucet;
//   • otherwise → a public network through the provider key in
//     ../off-chain/.env.local, with a browser wallet extension (CIP-30).

type InjectedConfig = {
  network: string;
  devnet: boolean;
  providerProxy: string;
  demeterApiKey: string;
  blockfrostProjectId: string;
  treasury: TreasuryDeployment | null;
};

declare const __MISTHOS_CONFIG__: InjectedConfig;
export const config: InjectedConfig = __MISTHOS_CONFIG__;

export type ChainProvider = BlockfrostProvider | YaciProvider;

/** Why the UI cannot reach a chain, or null when it can. */
export function providerProblem(): string | null {
  if (config.devnet || config.providerProxy || config.demeterApiKey || config.blockfrostProjectId) {
    return null;
  }
  return (
    "No provider is configured. Set DEMETER_API_KEY or BLOCKFROST_PROJECT_ID in " +
    "off-chain/.env.local, or start a local devnet with `just -f devnet/Justfile dev`, " +
    "then restart `just frontend`."
  );
}

export function createProvider(): ChainProvider {
  if (config.devnet) {
    // Through the dev server's proxy, so the browser needs no CORS allowance.
    const base = window.location.origin;
    return new YaciProvider(`${base}/devnet-indexer/`, `${base}/devnet-admin`);
  }
  if (config.providerProxy) {
    // The hosted app: the key stays on the server (api/bf.js).
    return new BlockfrostProvider(`${window.location.origin}${config.providerProxy}`);
  }
  if (config.demeterApiKey) {
    return new BlockfrostProvider(
      `https://${config.demeterApiKey}.cardano-${config.network}.blockfrost-m1.demeter.run/api/v0`,
    );
  }
  return new BlockfrostProvider(config.blockfrostProjectId);
}

/** The network to build for: a public one by name, a devnet by its own slot clock. */
export async function resolveNetwork(provider: ChainProvider): Promise<NetworkInput> {
  if (!config.devnet) return config.network as NetworkInput;
  const block = await provider.get("blocks/latest");
  const slot = Number(block?.slot);
  const time = Number(block?.time);
  if (!Number.isFinite(slot) || !Number.isFinite(time)) {
    throw new Error("The devnet returned no latest block");
  }
  return customNetwork({
    name: "devnet",
    systemStart: time * 1000 - slot * 1000,
    slotLengthMs: 1000,
    epochLength: 432000,
  });
}

/** The chain's "now": the latest block's time (POSIX ms). */
export async function chainNow(provider: ChainProvider): Promise<number> {
  const block = await provider.get("blocks/latest");
  return Number(block.time) * 1000;
}

// ------------------------------------------------------------------ wallets

export type Connected = {
  wallet: TxWallet;
  address: string;
  keyHash: string;
  label: string;
};

type Cip30Entry = { name?: string; icon?: string; enable: () => Promise<unknown> };

/** Browser wallet extensions that expose CIP-30, one entry per wallet. */
export function installedWallets(): { id: string; name: string; icon?: string }[] {
  const cardano = (window as unknown as { cardano?: Record<string, Cip30Entry> }).cardano ?? {};
  const seen = new Set<string>();
  return Object.entries(cardano)
    .filter(([, entry]) => typeof entry?.enable === "function" && typeof entry.name === "string")
    .map(([id, entry]) => ({ id, name: entry.name ?? id, icon: entry.icon }))
    // Some extensions register themselves under two keys.
    .filter((w) => {
      const key = w.name.trim().toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function connectExtension(id: string): Promise<Connected> {
  const cardano = (window as unknown as { cardano: Record<string, Cip30Entry> }).cardano;
  const entry = cardano[id];
  if (!entry) throw new Error(`Wallet ${id} is not installed`);
  const { BrowserWallet } = await import("@meshsdk/core");
  const wallet = await BrowserWallet.enable(id);
  const address = await wallet.getChangeAddress();
  const expected = config.network === "mainnet" ? 1 : 0;
  if ((await wallet.getNetworkId()) !== expected) {
    throw new Error(`Switch ${entry.name ?? id} to ${config.network} and connect again`);
  }
  return {
    wallet: wallet as unknown as TxWallet,
    address,
    keyHash: paymentKeyHash(address),
    label: entry.name ?? id,
  };
}

/** Names of the built-in devnet test wallets: one team admin, two contributors. */
export const DEVNET_ROLES = ["Admin", "Ada", "Kofi"] as const;
export type DevnetRole = (typeof DEVNET_ROLES)[number];

/**
 * A throwaway devnet wallet for `role`. Its mnemonic is generated once and
 * kept in this browser's localStorage; it only ever holds faucet funds.
 */
export async function connectDevnetWallet(
  provider: ChainProvider,
  role: DevnetRole,
): Promise<Connected> {
  const key = `misthos.devnet.wallet.${role}`;
  let words = (localStorage.getItem(key) ?? "").split(" ").filter(Boolean);
  if (words.length < 12) {
    const brewed = MeshWallet.brew();
    words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
    localStorage.setItem(key, words.join(" "));
  }
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  return { wallet, address, keyHash: paymentKeyHash(address), label: `${role} (devnet)` };
}

/** Lovelace at an address. */
export async function balanceOf(provider: ChainProvider, address: string): Promise<bigint> {
  const utxos = await provider.fetchAddressUTxOs(address);
  return utxos.reduce(
    (sum, u) => sum + BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"),
    0n,
  );
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Fund a devnet wallet from the faucet: spending money plus a small collateral UTxO. */
export async function devnetTopup(provider: ChainProvider, address: string): Promise<void> {
  if (!(provider instanceof YaciProvider)) return;
  const before = (await provider.fetchAddressUTxOs(address)).length;
  for (const ada of ["2000", "10"]) {
    for (let attempt = 0; ; attempt++) {
      try {
        await provider.addressTopup(address, ada);
        break;
      } catch (err) {
        // The faucet refuses while its previous payment is unconfirmed.
        if (attempt >= 30) throw err;
        await wait(2000);
      }
    }
  }
  for (let i = 0; i < 90; i++) {
    if ((await provider.fetchAddressUTxOs(address)).length >= before + 2) return;
    await wait(1000);
  }
  throw new Error(
    "The faucet funds did not arrive. The devnet's indexer may have stopped: restart the devnet.",
  );
}

/**
 * Sign with the connected wallet, submit, and wait until the indexer lists the
 * transaction at every address in `seenAt`, so the next read is not stale.
 */
export async function send(
  provider: ChainProvider,
  built: BuiltTx,
  seenAt: string[],
): Promise<string> {
  await built.sign();
  await built.submit();
  const { txHash } = built;
  for (const address of seenAt) {
    for (let i = 0; ; i++) {
      try {
        const utxos = await provider.fetchAddressUTxOs(address);
        if (utxos.some((u) => u.input.txHash === txHash)) break;
      } catch {
        // Indexers answer 404 for an address with no history yet.
      }
      if (i >= 240) throw new Error(`Timed out waiting for transaction ${txHash}`);
      await wait(1500);
    }
  }
  return txHash;
}

// --------------------------------------------------------------- deployment

const deploymentKey = () => `misthos.treasury.${config.devnet ? "devnet" : config.network}`;

/** The project's own deployed treasury (../off-chain/treasury.json), if any. */
export function demoDeployment(): TreasuryDeployment | null {
  return config.devnet ? null : config.treasury;
}

/** A treasury this visitor opened in this browser, if any. */
export function ownDeployment(): TreasuryDeployment | null {
  let saved: string | null = null;
  try {
    saved = localStorage.getItem(deploymentKey());
  } catch {
    return null;
  }
  if (!saved) return null;
  try {
    return JSON.parse(saved) as TreasuryDeployment;
  } catch {
    forgetDeployment();
    return null;
  }
}

/** The treasury to show: one opened in this browser, else the project's demo treasury. */
export function loadDeployment(): TreasuryDeployment | null {
  return ownDeployment() ?? demoDeployment();
}

export function isDemoDeployment(deployment: TreasuryDeployment | null): boolean {
  const demo = demoDeployment();
  return (
    !!demo &&
    !!deployment &&
    demo.walletSeed.txHash === deployment.walletSeed.txHash &&
    demo.walletSeed.outputIndex === deployment.walletSeed.outputIndex
  );
}

export function saveDeployment(deployment: TreasuryDeployment): void {
  try {
    localStorage.setItem(deploymentKey(), JSON.stringify(deployment));
  } catch {
    // Storage unavailable: the treasury stays open for this visit only.
  }
}

export function forgetDeployment(): void {
  try {
    localStorage.removeItem(deploymentKey());
  } catch {
    // Nothing stored.
  }
}

// ------------------------------------------------------------------ display

const ADA = 1_000_000n;

export function formatAda(lovelace: bigint): string {
  const negative = lovelace < 0n;
  const value = negative ? -lovelace : lovelace;
  const whole = (value / ADA).toLocaleString("en-US");
  const fraction = (value % ADA).toString().padStart(6, "0").slice(0, 2);
  return `${negative ? "-" : ""}${whole}.${fraction}`;
}

export function parseAda(text: string): bigint | null {
  const n = Number(text);
  if (text.trim() === "" || !Number.isFinite(n) || n <= 0) return null;
  return BigInt(Math.round(n * 1_000_000));
}

export function short(value: string, head = 10, tail = 6): string {
  return value.length <= head + tail + 1 ? value : `${value.slice(0, head)}…${value.slice(-tail)}`;
}

export function formatDuration(ms: number): string {
  if (ms < 0) ms = 0;
  const minutes = ms / 60_000;
  if (minutes < 1) return `${Math.round(ms / 1000)} s`;
  if (minutes < 120) return `${Math.round(minutes)} min`;
  const hours = minutes / 60;
  if (hours < 48) return `${Math.round(hours)} h`;
  return `${Math.round(hours / 24)} days`;
}

export function errorText(err: unknown): string {
  let message = err instanceof Error ? err.message : String(err);
  // Provider errors arrive as JSON: { data: { status_code, message }, status }.
  if (message.startsWith("{")) {
    try {
      const parsed = JSON.parse(message) as {
        status?: number;
        data?: { status_code?: number; message?: string };
      };
      const status = parsed.data?.status_code ?? parsed.status;
      if (status === 404) return "Not found on chain yet. It may still be confirming: try again in a moment.";
      if (status === 429 || status === 402) return "The chain provider is rate-limiting requests. Wait a minute and try again.";
      if (status && status >= 500) return "The chain provider is unavailable right now. Try again shortly.";
      if (parsed.data?.message) message = parsed.data.message;
    } catch {
      // Not JSON after all: fall through with the raw text.
    }
  }
  if (/withdrawal: script evaluation failed/.test(message)) {
    return "Rejected by the payroll rule: every payout must be a stream to a roster member, within the cap, the allowed length and the claim window.";
  }
  if (/spend: script evaluation failed/.test(message)) {
    return "Rejected by the treasury: this wallet is not one of its signers, or more signatures are required.";
  }
  if (/declined|refused|user/i.test(message) && message.length < 120) return message;
  return message.split("\n")[0]!.slice(0, 280);
}
