import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig(async () => {
  const migrations = await readD1Migrations('./migrations');
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: './wrangler.toml' },
        remoteBindings: false,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            WEBHOOK_SECRET: 'test-secret',
            APIFY_TOKEN: 'apify-token',
            GROQ_API_KEY: 'groq-key',
            SMARTLEAD_API_KEY: 'sl-key',
            SMARTLEAD_CAMPAIGN_ID: '777',
            REQUIRE_APPROVAL: 'true',
            NOTIFY_EMAIL: 'me@example.com',
          },
        },
      }),
    ],
    test: { setupFiles: ['./test/setup.ts'] },
  };
});
