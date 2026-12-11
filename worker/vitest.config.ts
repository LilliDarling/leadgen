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
          // A second, empty database for the migration test (old schema + data, then 0003).
          d1Databases: ['MIGRATION_DB'],
          bindings: {
            TEST_MIGRATIONS: migrations,
            WEBHOOK_SECRET: 'test-secret',
            APIFY_TOKEN: 'apify-token',
            GROQ_API_KEY: 'groq-key',
            SMARTLEAD_API_KEY: 'sl-key',
            SMARTLEAD_CAMPAIGN_ID: '777',
            REQUIRE_APPROVAL: 'true',
            MARK_SECRET: 'mark-secret',
            PUBLIC_URL: 'https://w.test',
          },
        },
      }),
    ],
    test: { setupFiles: ['./test/setup.ts'] },
  };
});
