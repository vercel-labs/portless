import { defineConfig } from "vitest/config";
import { skillCatalogDefines } from "./skill-catalog";

export default defineConfig({
  define: skillCatalogDefines(),
  test: {
    testTimeout: process.platform === "win32" ? 30_000 : 5_000,
    env: { PORTLESS_OPENSSL_TIMEOUT_MS: "60000" },
  },
});
