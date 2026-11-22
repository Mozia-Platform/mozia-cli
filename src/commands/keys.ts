import { apiRequest } from '../api.js';
import { loadConfig } from '../config.js';
import { pageQuery, parseId } from '../validate.js';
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

      const appId = parseId('--app', opts.app);
      const query = pageQuery(opts);

      if (opts.includeRevoked) {
        query.set('include_revoked', 'true');
      }

      const response = await apiRequest<KeyListResponse>(`/apps/${appId}/keys?${query.toString()}`);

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

      const appId = parseId('--app', opts.app);
      const response = await apiRequest<KeyCreateResponse>(`/apps/${appId}/keys`, {
        method: 'POST',
        body: {
          key_type: opts.type,
          expires_at: opts.expiresAt ?? null,
          scopes: opts.scope?.length ? opts.scope : undefined,
        },
      });

      const keyType = response.data.key.key_type;
      console.log(`Created ${keyType} for app ${appId}`);
      console.log(`Raw key: ${response.data.raw_key}`);
      console.log('This is the only time the raw key is shown.');
      console.log(keyHint(keyType));

      if (response.data.warning) {
        console.log(response.data.warning);
      }
    });
}

// Which header a key goes in depends on its type and the route group (Core
// docs-site/guide/authentication.md and app/Enums/AppKeyType.php): data routes read
// X-Mozia-App-Key, management routes read only X-Mozia-Api-Key.
const PUBLIC_TYPES = new Set(['application_id', 'client_key', 'javascript_key', 'dotnet_key']);
const MANAGEMENT_TYPES = new Set(['admin', 'read', 'write']);

function keyHint(keyType: string): string {
  if (PUBLIC_TYPES.has(keyType)) {
    return 'Public client key: use it as the SDK appKey / X-Mozia-App-Key header in apps and browsers. ' +
      'It cannot call management routes.';
  }
  if (MANAGEMENT_TYPES.has(keyType)) {
    return 'Secret management key: send it as X-Mozia-Api-Key on app management routes, from servers only. Never ship it in a client.';
  }
  if (keyType === 'webhook_key') {
    return 'Secret webhook key: use it to verify webhook signatures, on servers only. Never ship it in a client.';
  }
  return 'Secret server key: never ship it in a client. Send it as X-Mozia-App-Key on data routes ' +
    '(records, files, auth) or as X-Mozia-Api-Key on management routes its type allows.';
}

function ensureLoggedIn(): void {
  const config = loadConfig();
  if (!config.token) {
    console.error('Not logged in. Run: mozia login');
    process.exit(1);
  }
}
