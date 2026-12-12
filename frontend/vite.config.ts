import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";
import wasm from "vite-plugin-wasm";

// The frontend is a thin UI over the off-chain library (../off-chain/src),
// so both always build the same transactions. It reads the same configuration
// the rest of the project does:
//   ../.env                 CARDANO_NETWORK, and INDEXER_URL while a devnet runs
//   ../off-chain/.env.local the provider key (never the mnemonic)
//   ../off-chain/treasury.json  the deployed treasury, if one was opened
const root = resolve(__dirname, "..");
const offChain = resolve(root, "off-chain");

export default defineConfig(({ mode }) => {
  const shared = loadEnv(mode, root, "");
  const secrets = loadEnv(mode, offChain, "");
  const env = { ...shared, ...secrets };

  const indexerUrl = (shared.INDEXER_URL ?? "").trim();
  const adminUrl = (shared.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
  const treasuryFile = resolve(offChain, "treasury.json");
  const hosted = Boolean(process.env.VERCEL) || process.env.MISTHOS_PROVIDER_PROXY === "1";

  const config = {
    network: (env.CARDANO_NETWORK ?? "preprod").trim(),
    // A local devnet is reached through the dev server (see `proxy` below).
    devnet: indexerUrl !== "",
    // Hosted builds (Vercel) reach the provider through the server-side proxy
    // in api/bf.js, so the key never ships in the page. Local builds read it
    // from ../off-chain/.env.local and call the provider directly.
    providerProxy: hosted ? "/api/bf" : "",
    demeterApiKey: hosted ? "" : (env.DEMETER_API_KEY ?? "").trim(),
    blockfrostProjectId: hosted ? "" : (env.BLOCKFROST_PROJECT_ID ?? "").trim(),
    treasury: existsSync(treasuryFile)
      ? JSON.parse(readFileSync(treasuryFile, "utf-8"))
      : null,
  };

  return {
    plugins: [
      react(),
      wasm(),
      nodePolyfills(),
    ],
    define: {
      __MISTHOS_CONFIG__: JSON.stringify(config),
    },
    resolve: {
      alias: {
        "@misthos": resolve(offChain, "src/misthos.ts"),
        // The off-chain source is compiled into this bundle, so its imports
        // must resolve to this package's copy of Mesh and the library (one
        // copy for the UI and the transaction builders).
        "@meshsdk/core": resolve(__dirname, "node_modules/@meshsdk/core"),
        "@contracts-library/meshjs": resolve(
          __dirname,
          "node_modules/@contracts-library/meshjs",
        ),
      },
    },
    server: {
      port: 5173,
      fs: { allow: [root] },
      proxy: indexerUrl
        ? {
            "/devnet-indexer": {
              target: new URL(indexerUrl).origin,
              changeOrigin: true,
              rewrite: (path) =>
                path.replace(/^\/devnet-indexer/, new URL(indexerUrl).pathname.replace(/\/$/, "")),
            },
            "/devnet-admin": {
              target: adminUrl,
              changeOrigin: true,
              rewrite: (path) => path.replace(/^\/devnet-admin/, ""),
            },
          }
        : undefined,
    },
    build: {
      target: "esnext",
      // Load CommonJS dependencies in Node's order (some of Mesh's have import cycles).
      commonjsOptions: { strictRequires: true, transformMixedEsModules: true },
    },
    optimizeDeps: { esbuildOptions: { target: "esnext" } },
  };
});
