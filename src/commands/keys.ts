import { apiRequest } from '../api.js';
import { loadConfig } from '../config.js';
import type { Command } from 'commander';

interface AppKeyItem {
  id: number;
  key_type: string;
  name?: string | null;
  masked_key?: string | null;
  scopes?: string[] | null;
  is_revoked?: boolean;
  expires_at?: string | null;
  created_at?: string | null;
}

interface KeyListResponse {
  success: boolean;
  data: AppKeyItem[];
  meta?: { total: number; limit: number; skip: number } | null;
}

interface KeyCreateResponse {
  success: boolean;
  data: {
    key: AppKeyItem;
    raw_key: string;
    warning?: string;
  };
}

export function keysCommand(program: Command): void {
  const keys = program
    .command('keys')
    .description('Manage app keys');

  keys
    .command('list')
    .description('List keys for an app')
    .requiredOption('-a, --app <id>', 'App ID')
    .option('-l, --limit <n>', 'Limit', '20')
    .option('-s, --skip <n>', 'Skip', '0')
    .option('--include-revoked', 'Include revoked keys', false)
    .action(async (opts) => {
      ensureLoggedIn();

      const query = new URLSearchParams({
        limit: String(opts.limit),
        skip: String(opts.skip),
      });

      if (opts.includeRevoked) {
        query.set('include_revoked', 'true');
      }

      const response = await apiRequest<KeyListResponse>(`/apps/${opts.app}/keys?${query.toString()}`);

      if (!response.data?.length) {
        console.log('No app keys found.');
        return;
      }

      console.table(
        response.data.map((key) => ({
          id: key.id,
          type: key.key_type,
          masked_key: key.masked_key ?? '-',
          revoked: key.is_revoked ? 'yes' : 'no',
          expires_at: key.expires_at ?? '-',
        })),
      );
      console.log(`Total: ${response.meta?.total ?? '-'}`);
    });

  keys
    .command('create')
    .description('Create an app key')
    .requiredOption('-a, --app <id>', 'App ID')
    .option('-t, --type <type>', 'Key type', 'rest_api_key')
    .option('-e, --expires-at <datetime>', 'Expiry timestamp, for example 2026-12-31T23:59:59Z')
    .option('--scope <scope...>', 'Optional scopes')
    .action(async (opts) => {
      ensureLoggedIn();

      const response = await apiRequest<KeyCreateResponse>(`/apps/${opts.app}/keys`, {
        method: 'POST',
        body: {
          key_type: opts.type,
          expires_at: opts.expiresAt ?? null,
          scopes: opts.scope?.length ? opts.scope : undefined,
        },
      });

      console.log(`Created ${response.data.key.key_type} for app ${opts.app}`);
      console.log(`Raw key: ${response.data.raw_key}`);
      console.log('Use this as X-Mozia-App-Key or the SDK appKey value.');

      if (response.data.warning) {
        console.log(response.data.warning);
      }
    });
}

function ensureLoggedIn(): void {
  const config = loadConfig();
  if (!config.token) {
    console.error('Not logged in. Run: mozia login');
    process.exit(1);
  }
}
