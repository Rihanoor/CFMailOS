import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            DEV_MODE: "true",
            APP_URL: "http://localhost:5173",
            API_URL: "http://localhost:5173",
            SETUP_TOKEN: "test-setup-token-0123456789abcdef",
            APP_SECRET: "test-app-secret-0123456789abcdef0123456789",
            CLOUDFLARE_ACCOUNT_ID: "",
            CLOUDFLARE_API_TOKEN: "",
            WEBHOOK_ALLOWED_HOSTS: "example.com",
          },
        },
      }),
    ],
    test: { setupFiles: ["./tests/setup.ts"] },
  };
});
