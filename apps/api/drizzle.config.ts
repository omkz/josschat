import { defineConfig } from 'drizzle-kit';

// Used only by `pnpm --filter @josschat/api db:generate` to write versioned
// migrations. Migrations are applied by `db:migrate` (src/infrastructure/database/migrateCli.ts).
export default defineConfig({
  dialect: 'sqlite',
  schema: './src/infrastructure/database/schema.ts',
  out: './drizzle',
  strict: true,
  verbose: true,
});
