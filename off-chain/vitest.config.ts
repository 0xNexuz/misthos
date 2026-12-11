import { defineConfig } from "vitest/config";

// The integration tests share one local devnet and its faucet, and each takes
// minutes. Running test files one at a time keeps them from competing for the
// faucet and from overloading the indexer on slower machines.
export default defineConfig({
  test: {
    fileParallelism: false,
  },
});
