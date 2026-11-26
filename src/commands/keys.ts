import { ApiError, apiRequest } from '../api.js';
import { loadConfig } from '../config.js';
import { pageQuery, parseId } from '../validate.js';
import { keyUsageHint, printCreatedKeyNotes, safeHint, type AppKeyItem } from '../keyOutput.js';
import type { Command } from 'commander';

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

/** A table cell: '-' for a missing, null or empty field, never "undefined" or "null". */
function cell(value: unknown): string {
  if (value === undefined || value === null || value === '') return '-';
  return String(value);
}

/** Core's status when sent; older Core is read from its flags, '-' when it says nothing. */
function keyStatus(key: AppKeyItem): string {
  if (typeof key.status === 'string' && key.status !== '') return key.status;
  if (key.is_revoked === true) return 'revoked';
  if (key.is_expired === true) return 'expired';
  if (key.is_active === true || key.is_revoked === false) return 'active';
  return '-';
}

export function keysCommand(program: Command): void {
  const keys = program
    .command('keys')
    .description('Manage app keys');

  keys
    .command('list')
    .description('List keys for an app (names, fingerprints and status; never key values)')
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

      let response: KeyListResponse;
      try {
        response = await apiRequest<KeyListResponse>(`/apps/${appId}/keys?${query.toString()}`);
      } catch (error) {
        if (error instanceof ApiError && error.status === 403) {
          error.hint = `Listing keys needs the key-management permission on app ${appId}. ` +
            'Ask an app owner or admin to grant it, or to list the keys for you.';
        }
        throw error;
      }

      if (!response.data?.length) {
        console.log('No app keys found.');
        return;
      }

      // last_used_at only when the server reports it at all.
      const withLastUsed = response.data.some((key) => key !== null && typeof key === 'object' && 'last_used_at' in key);

      console.table(
        response.data.map((key) => {
          const row: Record<string, string | number> = {
            id: typeof key.id === 'number' ? key.id : cell(key.id),
            name: cell(key.name),
            type: cell(key.key_type),
            fingerprint: cell(safeHint(key)),
            status: keyStatus(key),
            created_at: cell(key.created_at),
            expires_at: cell(key.expires_at),
          };
          if (withLastUsed) row.last_used_at = cell(key.last_used_at);
          return row;
        }),
      );
      console.log(`Total: ${response.meta?.total ?? '-'}`);
    });

  keys
    .command('create')
    .description('Create an app key (its value is shown once)')
    .requiredOption('-a, --app <id>', 'App ID')
    .option('-t, --type <type>', 'Key type', 'rest_api_key')
    .option('-n, --name <name>', 'Key name (older servers name it after the type)')
    .option('-e, --expires-at <datetime>', 'Expiry timestamp, for example 2026-12-31T23:59:59Z')
    .option('--scope <scope...>', 'Optional scopes')
    .action(async (opts) => {
      ensureLoggedIn();

      const appId = parseId('--app', opts.app);
      const response = await apiRequest<KeyCreateResponse>(`/apps/${appId}/keys`, {
        method: 'POST',
        body: {
          key_type: opts.type,
          name: opts.name,
          expires_at: opts.expiresAt ?? null,
          scopes: opts.scope?.length ? opts.scope : undefined,
        },
      });

      const key = response.data.key;
      const keyType = key.key_type ?? opts.type;
      console.log(`Created ${keyType} for app ${appId}`);
      if (typeof key.name === 'string' && key.name !== '') {
        console.log(`Name: ${key.name}`);
      }
      // The value stays on stdout, prefixed as before, for scripts that read this line.
      console.log(`Raw key: ${response.data.raw_key}`);
      const hint = safeHint(key);
      if (hint) {
        console.log(`Fingerprint: ${hint}`);
      }
      console.log('This is the only time the raw key is shown.');
      console.log(keyUsageHint(keyType));

      if (response.data.warning) {
        console.log(response.data.warning);
      }
      printCreatedKeyNotes(key);
    });
}

function ensureLoggedIn(): void {
  const config = loadConfig();
  if (!config.token) {
    console.error('Not logged in. Run: mozia login');
    process.exit(1);
  }
}
