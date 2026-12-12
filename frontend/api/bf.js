// Server-side proxy to the Blockfrost-compatible provider, for the hosted app.
//
// A page on the public web must not carry the provider key, so the hosted
// frontend calls /api/bf/<path> and this function adds the key on the server.
// It reads the same variables as off-chain/.env.local:
//   DEMETER_API_KEY        a Demeter Blockfrost port key, or
//   BLOCKFROST_PROJECT_ID  a blockfrost.io project id
//   CARDANO_NETWORK        optional, defaults to preprod
// Locally (`just frontend`) this file is not used.

const SAFE_PATH = /^[A-Za-z0-9_\-./:]+$/;

// Only what the app needs: chain reads, and submitting or evaluating a
// transaction. Everything else is refused, so the deployment's key cannot be
// used as a general-purpose provider.
const READ_PREFIXES = [
  "blocks/",
  "addresses/",
  "txs/",
  "epochs/",
  "accounts/",
  "scripts/",
  "assets/",
  "genesis",
  "network",
];
const WRITE_PATHS = ["tx/submit", "utils/txs/evaluate", "utils/txs/evaluate/utxos"];

function allowed(method, path) {
  if (method === "POST") return WRITE_PATHS.includes(path);
  return READ_PREFIXES.some((prefix) => path === prefix || path.startsWith(prefix));
}

function upstream() {
  const network = (process.env.CARDANO_NETWORK || "preprod").trim();
  const demeter = (process.env.DEMETER_API_KEY || "").trim();
  if (demeter) {
    return {
      base: `https://${demeter}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`,
      headers: {},
    };
  }
  const projectId = (process.env.BLOCKFROST_PROJECT_ID || "").trim();
  if (projectId) {
    return {
      base: `https://cardano-${network}.blockfrost.io/api/v0`,
      headers: { project_id: projectId },
    };
  }
  return null;
}

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function handle(request) {
  const target = upstream();
  if (!target) {
    return json(503, {
      status_code: 503,
      error: "Provider not configured",
      message: "Set DEMETER_API_KEY or BLOCKFROST_PROJECT_ID for this deployment.",
    });
  }

  const url = new URL(request.url);
  // /api/bf/<path> is rewritten to /api/bf?path=<path> (see vercel.json).
  let path = url.searchParams.getAll("path").join("/");
  if (!path && url.pathname.startsWith("/api/bf/")) {
    path = url.pathname.slice("/api/bf/".length);
  }
  path = path.replace(/^\/+/, "");
  if (!path || !SAFE_PATH.test(path) || path.includes("..")) {
    return json(400, { status_code: 400, error: "Bad Request", message: "Invalid path." });
  }
  if (!allowed(request.method, path)) {
    return json(403, { status_code: 403, error: "Forbidden", message: "This path is not proxied." });
  }
  url.searchParams.delete("path");
  const query = url.searchParams.toString();

  const headers = { ...target.headers };
  const contentType = request.headers.get("content-type");
  if (contentType) headers["content-type"] = contentType;
  const accept = request.headers.get("accept");
  if (accept) headers.accept = accept;

  const init = { method: request.method, headers };
  if (request.method === "POST") init.body = Buffer.from(await request.arrayBuffer());

  let response;
  try {
    response = await fetch(`${target.base}/${path}${query ? `?${query}` : ""}`, init);
  } catch {
    return json(502, { status_code: 502, error: "Bad Gateway", message: "The provider could not be reached." });
  }
  return new Response(await response.arrayBuffer(), {
    status: response.status,
    headers: {
      "content-type": response.headers.get("content-type") || "application/json",
      "cache-control": "no-store",
    },
  });
}

export function GET(request) {
  return handle(request);
}

export function POST(request) {
  return handle(request);
}
