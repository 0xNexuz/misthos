import { type NetworkInput } from "@meshsdk/core";
import {
  DEFAULT_CLAIM_WINDOW_MS,
  hasPayrollBlueprint,
  launchSigners,
  openTreasury,
  paymentKeyHash,
  type PayrollConfig,
  type Stream,
  Treasury,
  type TreasuryDeployment,
} from "@misthos";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Artwork, Mark } from "./Artwork";

import {
  balanceOf,
  chainNow,
  type ChainProvider,
  config,
  type Connected,
  connectDevnetWallet,
  connectExtension,
  createProvider,
  DEVNET_ROLES,
  devnetTopup,
  errorText,
  forgetDeployment,
  formatAda,
  formatDuration,
  installedWallets,
  isDemoDeployment,
  loadDeployment,
  parseAda,
  providerProblem,
  resolveNetwork,
  saveDeployment,
  send,
  short,
} from "./chain";

type Tab = "treasury" | "payroll" | "pay";

type TreasuryView = {
  lovelace: bigint;
  config: PayrollConfig;
  members: string[];
  threshold: number;
};

const UNITS = { minutes: 60_000, hours: 3_600_000, days: 86_400_000 } as const;
type Unit = keyof typeof UNITS;

export function App() {
  const problem = providerProblem();
  const provider = useMemo<ChainProvider | null>(() => (problem ? null : createProvider()), [problem]);
  const [network, setNetwork] = useState<NetworkInput | null>(null);
  const [connected, setConnected] = useState<Connected | null>(null);
  const [walletAda, setWalletAda] = useState<bigint | null>(null);
  const [deployment, setDeployment] = useState<TreasuryDeployment | null>(() => loadDeployment());
  const [view, setView] = useState<TreasuryView | null>(null);
  const [streams, setStreams] = useState<Stream[]>([]);
  const [now, setNow] = useState<number>(Date.now());
  const [tab, setTab] = useState<Tab>("treasury");
  // Showing the "open a treasury" form although a treasury is already loaded.
  const [opening, setOpening] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  useEffect(() => {
    if (!provider) return;
    resolveNetwork(provider).then(setNetwork, (err) =>
      setNotice({ kind: "error", text: errorText(err) }),
    );
  }, [provider]);

  const treasury = useMemo(() => {
    if (!provider || !network || !connected || !deployment) return null;
    try {
      return new Treasury({ provider, wallet: connected.wallet, network, deployment });
    } catch {
      return null;
    }
  }, [provider, network, connected, deployment]);

  const refresh = useCallback(async () => {
    if (!provider) return;
    try {
      setNow(await chainNow(provider));
      if (connected) setWalletAda(await balanceOf(provider, connected.address));
      if (treasury && connected) {
        const [state, signers] = await Promise.all([
          treasury.fetch(),
          treasury.fetchSignersConfig(),
        ]);
        setView({ lovelace: state.lovelace, config: state.config, ...signers });
        setStreams(await treasury.streamsOf({ kind: "key", hash: connected.keyHash }));
      } else {
        setView(null);
        setStreams([]);
      }
    } catch (err) {
      setNotice({ kind: "error", text: errorText(err) });
    }
  }, [provider, connected, treasury]);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 15_000);
    return () => clearInterval(timer);
  }, [refresh]);

  /** Run one user action with a busy label, a result notice and a refresh. */
  const act = async (label: string, action: () => Promise<string | void>) => {
    setBusy(label);
    setNotice(null);
    try {
      const result = await action();
      if (result) setNotice({ kind: "ok", text: result });
    } catch (err) {
      setNotice({ kind: "error", text: errorText(err) });
    } finally {
      setBusy(null);
      await refresh();
    }
  };

  if (problem) {
    return (
      <Shell>
        <section className="card">
          <h2>Not connected</h2>
          <p>{problem}</p>
        </section>
      </Shell>
    );
  }
  if (!hasPayrollBlueprint()) {
    return (
      <Shell>
        <section className="card">
          <h2>Contracts not built</h2>
          <p>
            Run <code>just build</code> in the project root, then restart <code>just frontend</code>.
          </p>
        </section>
      </Shell>
    );
  }

  const isSigner = !!view && !!connected && view.members.includes(connected.keyHash);
  const isAdmin = !!deployment && !!connected && deployment.adminKeyHash === connected.keyHash;

  return (
    <Shell
      right={
        <WalletBar
          provider={provider!}
          connected={connected}
          walletAda={walletAda}
          busy={busy !== null}
          onConnect={(c) => {
            setConnected(c);
            setNotice(null);
          }}
          onDisconnect={() => setConnected(null)}
          onTopup={() =>
            act("Requesting test ada from the faucet", async () => {
              await devnetTopup(provider!, connected!.address);
              return "Test ada received.";
            })
          }
          onError={(text) => setNotice({ kind: "error", text })}
        />
      }
    >
      {busy && <div className="banner busy">{busy}…</div>}
      {notice && <div className={`banner ${notice.kind}`}>{notice.text}</div>}

      {!connected ? (
        <section className="hero">
          <Artwork />
          <h2>
            Pay your team
            <br />
            <em>as it earns.</em>
          </h2>
          <div className="hero-cols">
            <p>
              <span className="eyebrow">( 01 / Treasury )</span>
              A shared wallet for your team, with its signers and threshold kept on-chain.
            </p>
            <p>
              <span className="eyebrow">( 02 / Payroll rule )</span>
              Funds can leave only as salary streams to the roster, within a cap you set.
            </p>
            <p>
              <span className="eyebrow">( 03 / Streams )</span>
              Pay accrues every second. Contributors claim whenever they like.
            </p>
          </div>
          <p className="hero-cta">
            Connect a wallet above to see the live demo treasury, or open your own and run payroll.
          </p>
        </section>
      ) : !deployment || opening ? (
        <OpenTreasury
          connected={connected}
          onCancel={deployment ? () => setOpening(false) : undefined}
          disabled={busy !== null || !network}
          onOpen={(roster, policy) =>
            act("Opening the treasury (two transactions)", async () => {
              const input = { provider: provider!, wallet: connected.wallet, network: network! };
              const launch = await launchSigners({
                ...input,
                members: [connected.keyHash],
                threshold: 1,
              });
              await send(provider!, launch.built, [connected.address]);
              const opened = await openTreasury({
                ...input,
                signers: launch.signers,
                config: { ...policy, roster },
              });
              const scripts = new Treasury({ ...input, deployment: opened.deployment }).scripts;
              await send(provider!, opened.built, [connected.address, scripts.walletAddress]);
              saveDeployment(opened.deployment);
              setDeployment(opened.deployment);
              setOpening(false);
              setTab("treasury");
              return "Treasury opened.";
            })
          }
        />
      ) : !view || !treasury ? (
        <section className="card">
          <h2>Loading the treasury…</h2>
          <p className="muted">
            If this does not finish, the saved treasury may belong to another network or an old
            devnet.
          </p>
          <button
            className="ghost"
            onClick={() => {
              forgetDeployment();
              setDeployment(loadDeployment());
            }}
          >
            Forget this treasury
          </button>
        </section>
      ) : (
        <>
          <div className="band" aria-hidden="true">
            <Artwork compact />
          </div>
          {!config.devnet && (
            <div className="which">
              {isDemoDeployment(deployment) ? (
                <>
                  <span>
                    <strong>Demo treasury.</strong> This is the project's own treasury on{" "}
                    {config.network}
                    {isSigner ? "." : ": you can look around and deposit, but only its signer can run payroll."}
                  </span>
                  <button className="ghost" disabled={busy !== null} onClick={() => setOpening(true)}>
                    Open your own treasury
                  </button>
                </>
              ) : (
                <>
                  <span>
                    <strong>Your treasury.</strong> Opened from this browser and remembered here.
                  </span>
                  <button
                    className="ghost"
                    disabled={busy !== null}
                    onClick={() => {
                      forgetDeployment();
                      setView(null);
                      setDeployment(loadDeployment());
                    }}
                  >
                    Back to the demo treasury
                  </button>
                </>
              )}
            </div>
          )}
          <nav className="tabs">
            <button className={tab === "treasury" ? "on" : ""} onClick={() => setTab("treasury")}>
              Treasury
            </button>
            <button className={tab === "payroll" ? "on" : ""} onClick={() => setTab("payroll")}>
              Run payroll
            </button>
            <button className={tab === "pay" ? "on" : ""} onClick={() => setTab("pay")}>
              My pay{streams.length > 0 ? ` (${streams.length})` : ""}
            </button>
          </nav>

          {tab === "treasury" && (
            <TreasuryPanel
              view={view}
              treasury={treasury}
              deployment={deployment}
              isAdmin={isAdmin}
              isSigner={isSigner}
              disabled={busy !== null}
              onDeposit={(lovelace) =>
                act("Depositing", async () => {
                  const built = await treasury.deposit(lovelace);
                  const tx = await send(provider!, built, [
                    connected.address,
                    treasury.scripts.walletAddress,
                  ]);
                  return `Deposited ${formatAda(lovelace)} ada. Transaction ${short(tx)}.`;
                })
              }
            />
          )}

          {tab === "payroll" && (
            <PayrollPanel
              view={view}
              isSigner={isSigner}
              disabled={busy !== null}
              onRun={(requests) =>
                act("Running payroll", async () => {
                  const { built } = await treasury.runPayroll(requests, [connected.keyHash], {
                    // Devnet blocks come every second, so a short window is enough.
                    ttlMs: config.devnet ? 30_000 : undefined,
                  });
                  const tx = await send(provider!, built, [
                    connected.address,
                    treasury.scripts.walletAddress,
                    treasury.scripts.vestingAddress,
                  ]);
                  return `Opened ${requests.length} stream${requests.length === 1 ? "" : "s"}. Pay starts accruing ${config.devnet ? "in about 30 seconds" : "in about 3 minutes"}. Transaction ${short(tx)}.`;
                })
              }
            />
          )}

          {tab === "pay" && (
            <PayPanel
              streams={streams}
              now={now}
              disabled={busy !== null}
              onClaim={(stream) =>
                act("Claiming", async () => {
                  const built = await treasury.claim(stream);
                  const tx = await send(provider!, built, [connected.address]);
                  return `Claimed your accrued pay. Transaction ${short(tx)}.`;
                })
              }
            />
          )}
        </>
      )}
    </Shell>
  );
}

function Shell(props: { right?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="page">
      <header>
        <div className="brand">
          <Mark />
          <div>
            <h1>Misthos</h1>
            <p>Payroll streams · {config.devnet ? "local devnet" : config.network}</p>
          </div>
        </div>
        {props.right}
      </header>
      <main>{props.children}</main>
      <footer>
        <span>Built on the Cardano ContractsLibrary: smart wallet, settings and linear vesting.</span>
        <span>Testnet software, not audited.</span>
      </footer>
    </div>
  );
}

/** A button that opens a small menu below it; closes on outside click or Escape. */
function Menu(props: {
  label: ReactNode;
  className?: string;
  disabled?: boolean;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="menu" ref={ref}>
      <button
        className={props.className}
        disabled={props.disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        {props.label}
        <span className="caret" aria-hidden="true" />
      </button>
      {open && (
        <div className="menu-list" role="menu">
          {props.children(() => setOpen(false))}
        </div>
      )}
    </div>
  );
}

function WalletBar(props: {
  provider: ChainProvider;
  connected: Connected | null;
  walletAda: bigint | null;
  busy: boolean;
  onConnect: (c: Connected) => void;
  onDisconnect: () => void;
  onTopup: () => void;
  onError: (text: string) => void;
}) {
  const [connecting, setConnecting] = useState(false);
  const [copied, setCopied] = useState(false);
  const wallets = useMemo(() => installedWallets(), []);

  const connect = async (make: () => Promise<Connected>) => {
    setConnecting(true);
    try {
      props.onConnect(await make());
    } catch (err) {
      const text = errorText(err);
      props.onError(
        /during enable|declin|refus|cancel/i.test(text)
          ? `The wallet did not connect. Approve the request in the wallet and check it is set to ${config.network}.`
          : text,
      );
    } finally {
      setConnecting(false);
    }
  };

  if (props.connected) {
    const { label, address } = props.connected;
    return (
      <div className="wallet">
        <Menu
          className="ghost account"
          label={
            <>
              <span className="dot" aria-hidden="true" />
              <span className="mono">{short(address, 9, 4)}</span>
              <span className="muted">
                {props.walletAda === null ? "…" : `${formatAda(props.walletAda)} ada`}
              </span>
            </>
          }
        >
          {(close) => (
            <>
              <div className="menu-note">
                <strong>{label}</strong>
                <span className="mono" title={address}>
                  {short(address, 16, 8)}
                </span>
              </div>
              <button
                role="menuitem"
                onClick={() => {
                  void navigator.clipboard?.writeText(address).then(() => {
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1500);
                  });
                }}
              >
                {copied ? "Copied" : "Copy address"}
              </button>
              {config.devnet && (
                <button
                  role="menuitem"
                  disabled={props.busy}
                  onClick={() => {
                    close();
                    props.onTopup();
                  }}
                >
                  Get test ada
                </button>
              )}
              <button
                role="menuitem"
                className="danger"
                disabled={props.busy}
                onClick={() => {
                  close();
                  props.onDisconnect();
                }}
              >
                Disconnect
              </button>
            </>
          )}
        </Menu>
      </div>
    );
  }

  return (
    <div className="wallet">
      <Menu label={connecting ? "Connecting…" : "Connect wallet"} disabled={connecting}>
        {(close) =>
          config.devnet ? (
            <>
              <div className="menu-note">Devnet test wallets</div>
              {DEVNET_ROLES.map((role) => (
                <button
                  key={role}
                  role="menuitem"
                  onClick={() => {
                    close();
                    void connect(() => connectDevnetWallet(props.provider, role));
                  }}
                >
                  {role}
                </button>
              ))}
            </>
          ) : wallets.length === 0 ? (
            <div className="menu-note">
              No wallet extension found. Install Lace or Eternl, set it to {config.network}, and
              reload this page.
            </div>
          ) : (
            wallets.map((w) => (
              <button
                key={w.id}
                role="menuitem"
                onClick={() => {
                  close();
                  void connect(() => connectExtension(w.id));
                }}
              >
                {w.icon ? <img src={w.icon} alt="" /> : <span className="noicon" />}
                {w.name}
              </button>
            ))
          )
        }
      </Menu>
    </div>
  );
}

function OpenTreasury(props: {
  connected: Connected;
  disabled: boolean;
  onCancel?: () => void;
  onOpen: (roster: PayrollConfig["roster"], config: Omit<PayrollConfig, "roster">) => void;
}) {
  // Your own address first, so you can pay yourself and try the whole flow.
  const [roster, setRoster] = useState(props.connected.address);
  const [cap, setCap] = useState("1000");
  const [maxDays, setMaxDays] = useState("31");
  const [error, setError] = useState<string | null>(null);

  const submit = () => {
    const lines = roster.split(/[\s,]+/).filter(Boolean);
    const hashes: string[] = [];
    for (const line of lines) {
      try {
        hashes.push(/^[0-9a-fA-F]{56}$/.test(line) ? line.toLowerCase() : paymentKeyHash(line));
      } catch {
        return setError(`Not a valid address: ${short(line, 16, 6)}`);
      }
    }
    if (hashes.length === 0) return setError("Add at least one contributor address.");
    if (new Set(hashes).size !== hashes.length) return setError("An address is listed twice.");
    const maxPerStream = parseAda(cap);
    const days = Number(maxDays);
    if (maxPerStream === null) return setError("The cap must be a positive amount of ada.");
    if (!(days > 0)) return setError("The longest stream must be a positive number of days.");
    setError(null);
    props.onOpen(
      hashes.map((hash) => ({ kind: "key", hash })),
      {
        recovery: { kind: "key", hash: props.connected.keyHash },
        maxPerStream,
        minDuration: UNITS.minutes,
        maxDuration: Math.round(days * UNITS.days),
        claimWindow: DEFAULT_CLAIM_WINDOW_MS,
      },
    );
  };

  return (
    <section className="card">
      <span className="eyebrow">( New treasury )</span>
      <h2>Open a treasury</h2>
      <p className="muted">
        You become its owner (admin) and its signer. As signer you can move funds only as salary
        streams to the contributors listed here, within the cap. Your own address is on the
        roster so you can pay yourself and try the whole flow.
      </p>
      {!config.devnet && (
        <p className="muted">
          Takes two transactions; have at least 20 test ada in the wallet. Need test ada? Use
          the{" "}
          <a href="https://docs.cardano.org/cardano-testnets/tools/faucet" target="_blank" rel="noreferrer">
            Cardano testnet faucet
          </a>{" "}
          and pick {config.network}.
        </p>
      )}
      <label>
        Roster: one contributor address per line
        <textarea
          rows={4}
          value={roster}
          onChange={(e) => setRoster(e.target.value)}
          placeholder="addr_test1…"
        />
      </label>
      <div className="row">
        <label>
          Most one stream may pay (ada)
          <input value={cap} onChange={(e) => setCap(e.target.value)} inputMode="decimal" />
        </label>
        <label>
          Longest stream (days)
          <input value={maxDays} onChange={(e) => setMaxDays(e.target.value)} inputMode="decimal" />
        </label>
      </div>
      {error && <p className="field-error">{error}</p>}
      <div className="row actions">
        <button disabled={props.disabled} onClick={submit}>
          Open treasury
        </button>
        {props.onCancel && (
          <button className="ghost" disabled={props.disabled} onClick={props.onCancel}>
            Cancel
          </button>
        )}
      </div>
    </section>
  );
}

function TreasuryPanel(props: {
  view: TreasuryView;
  treasury: Treasury;
  deployment: TreasuryDeployment;
  isAdmin: boolean;
  isSigner: boolean;
  disabled: boolean;
  onDeposit: (lovelace: bigint) => void;
}) {
  const [amount, setAmount] = useState("");
  const lovelace = parseAda(amount);
  const { view, treasury } = props;
  const s = treasury.scripts;

  return (
    <>
      <section className="card">
        <div className="stat">
          <span className="muted">Treasury balance</span>
          <strong>{formatAda(view.lovelace)} ada</strong>
        </div>
        <div className="row">
          <label>
            Deposit (ada)
            <input
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              inputMode="decimal"
              placeholder="100"
            />
          </label>
          <button
            disabled={props.disabled || lovelace === null}
            onClick={() => lovelace !== null && props.onDeposit(lovelace)}
          >
            Deposit
          </button>
        </div>
        <p className="muted">
          Anyone can fund the treasury. Its signers can move funds out only as salary streams
          under the policy below. The owner (admin) can change the policy or close the treasury.
        </p>
      </section>

      <section className="card">
        <span className="eyebrow">( Policy )</span>
        <h2>Payroll policy</h2>
        <dl>
          <dt>Most one stream may pay</dt>
          <dd>{formatAda(view.config.maxPerStream)} ada</dd>
          <dt>Stream length</dt>
          <dd>
            {formatDuration(view.config.minDuration)} to {formatDuration(view.config.maxDuration)}
          </dd>
          <dt>Claim window</dt>
          <dd>{formatDuration(view.config.claimWindow)} after a stream ends</dd>
          <dt>Signatures needed</dt>
          <dd>
            {view.threshold} of {view.members.length}
            {props.isSigner ? " · you are a signer" : ""}
            {props.isAdmin ? " · you are the admin" : ""}
          </dd>
        </dl>
        <h3>Roster</h3>
        <ul className="list">
          {view.config.roster.map((payee) => (
            <li key={payee.hash}>
              <code>{payee.hash}</code>
            </li>
          ))}
        </ul>
      </section>

      <section className="card">
        <span className="eyebrow">( On chain )</span>
        <h2>On chain</h2>
        <dl className="addresses">
          <dt>Treasury address</dt>
          <dd>
            <code>{s.walletAddress}</code>
          </dd>
          <dt>Treasury policy ID</dt>
          <dd>
            <code>{s.walletHash}</code>
          </dd>
          <dt>Payroll rule script hash</dt>
          <dd>
            <code>{s.payrollHash}</code>
          </dd>
          <dt>Signers address</dt>
          <dd>
            <code>{s.settingsAddress}</code>
          </dd>
          <dt>Streams address</dt>
          <dd>
            <code>{s.vestingAddress}</code>
          </dd>
        </dl>
        <details>
          <summary>Deployment file</summary>
          <p className="muted">
            Save this as <code>off-chain/treasury.json</code> to use the same treasury from the
            command line and from other browsers.
          </p>
          <pre>{JSON.stringify(props.deployment, null, 2)}</pre>
        </details>
      </section>
    </>
  );
}

function PayrollPanel(props: {
  view: TreasuryView;
  isSigner: boolean;
  disabled: boolean;
  onRun: (
    requests: { beneficiary: PayrollConfig["roster"][number]; lovelace: bigint; durationMs: number }[],
  ) => void;
}) {
  const { view } = props;
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [length, setLength] = useState("30");
  const [unit, setUnit] = useState<Unit>("days");

  const durationMs = Math.round(Number(length) * UNITS[unit]);
  const requests = view.config.roster
    .map((payee) => ({ beneficiary: payee, lovelace: parseAda(amounts[payee.hash] ?? "") }))
    .filter((r): r is { beneficiary: typeof r.beneficiary; lovelace: bigint } => r.lovelace !== null)
    .map((r) => ({ ...r, durationMs }));
  const total = requests.reduce((sum, r) => sum + r.lovelace, 0n);

  let problem: string | null = null;
  if (!props.isSigner) problem = "This wallet is not a signer of the treasury.";
  else if (view.threshold > 1) {
    problem = `This treasury needs ${view.threshold} signatures. Signing with several wallets is available in the library, not yet in this page.`;
  } else if (!(durationMs > 0)) problem = "Enter how long the pay accrues over.";
  else if (durationMs < view.config.minDuration || durationMs > view.config.maxDuration) {
    problem = `Streams must run between ${formatDuration(view.config.minDuration)} and ${formatDuration(view.config.maxDuration)}.`;
  } else if (requests.some((r) => r.lovelace > view.config.maxPerStream)) {
    problem = `One stream may pay at most ${formatAda(view.config.maxPerStream)} ada.`;
  } else if (requests.some((r) => r.lovelace < 2_000_000n)) {
    problem = "The smallest stream is 2 ada.";
  } else if (total > view.lovelace - 2_000_000n) {
    problem = "The treasury does not hold enough for this run.";
  } else if (requests.length === 0) problem = "Enter an amount for at least one contributor.";

  return (
    <section className="card">
      <span className="eyebrow">( Payroll run )</span>
      <h2>Run payroll</h2>
      <p className="muted">
        Each contributor gets a stream that accrues evenly over the period and can be claimed at
        any time. A stream cannot be cancelled once opened, so keep periods short.
      </p>
      <table>
        <thead>
          <tr>
            <th>Contributor</th>
            <th>Pay (ada)</th>
          </tr>
        </thead>
        <tbody>
          {view.config.roster.map((payee) => (
            <tr key={payee.hash}>
              <td>
                <code title={payee.hash}>{short(payee.hash, 14, 8)}</code>
              </td>
              <td>
                <input
                  aria-label={`Pay for ${payee.hash}`}
                  value={amounts[payee.hash] ?? ""}
                  onChange={(e) => setAmounts({ ...amounts, [payee.hash]: e.target.value })}
                  inputMode="decimal"
                  placeholder="0"
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="row">
        <label>
          Accrues over
          <input value={length} onChange={(e) => setLength(e.target.value)} inputMode="decimal" />
        </label>
        <label>
          &nbsp;
          <select value={unit} onChange={(e) => setUnit(e.target.value as Unit)}>
            <option value="minutes">minutes</option>
            <option value="hours">hours</option>
            <option value="days">days</option>
          </select>
        </label>
      </div>
      <div className="stat">
        <span className="muted">Total for this run</span>
        <strong>{formatAda(total)} ada</strong>
      </div>
      {problem && <p className="field-error">{problem}</p>}
      <button disabled={props.disabled || problem !== null} onClick={() => props.onRun(requests)}>
        Run payroll
      </button>
    </section>
  );
}

function PayPanel(props: {
  streams: Stream[];
  now: number;
  disabled: boolean;
  onClaim: (stream: Stream) => void;
}) {
  if (props.streams.length === 0) {
    return (
      <section className="card">
        <h2>My pay</h2>
        <p className="muted">No open streams pay this wallet.</p>
      </section>
    );
  }
  return (
    <>
      {props.streams.map((stream) => {
        const { startTime, endTime } = stream.datum;
        const total = stream.datum.vesting[0]?.total ?? 0n;
        const progress = Math.max(0, Math.min(1, (props.now - startTime) / (endTime - startTime)));
        const status =
          props.now < startTime
            ? `Starts in ${formatDuration(startTime - props.now)}`
            : props.now >= endTime
              ? "Fully accrued"
              : `${formatDuration(endTime - props.now)} left`;
        return (
          <section className="card" key={`${stream.utxo.input.txHash}#${stream.utxo.input.outputIndex}`}>
            <div className="stat">
              <span className="muted">
                Stream of {formatAda(total)} ada · {status}
              </span>
              <strong>{formatAda(stream.claimable)} ada claimable</strong>
            </div>
            <div className="bar" role="progressbar" aria-valuenow={Math.round(progress * 100)}>
              <div style={{ width: `${progress * 100}%` }} />
            </div>
            <p className="muted">
              {formatAda(stream.locked)} ada still in the stream ·{" "}
              {new Date(startTime).toLocaleString()} → {new Date(endTime).toLocaleString()}
            </p>
            <button
              disabled={props.disabled || stream.claimable <= 0n}
              onClick={() => props.onClaim(stream)}
            >
              Claim
            </button>
          </section>
        );
      })}
    </>
  );
}
