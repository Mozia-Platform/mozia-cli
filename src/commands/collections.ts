import inquirer from 'inquirer';
import { apiRequest } from '../api.js';
import { loadConfig } from '../config.js';
import type { Command } from 'commander';

/** The record actions an app-user session can be granted on a collection. */
const APP_USER_ACTIONS = ['create', 'read', 'update', 'delete'] as const;

type AppUserAction = (typeof APP_USER_ACTIONS)[number];

type PermissionMap = Partial<Record<AppUserAction, boolean>> | null;

interface Collection {
  id: number;
  name: string;
  app_id: number;
  app_user_permissions?: PermissionMap;
  public_key_permissions?: PermissionMap;
}

interface CollectionResponse {
  success: boolean;
  data: Collection;
}

interface PaginatedCollectionsResponse {
  success: boolean;
  data: Collection[];
  meta?: { total: number; limit: number; skip: number } | null;
}

/** Renders a permission map the way an operator reads it, not as raw JSON. */
function describePermissions(permissions: PermissionMap | undefined): string {
  if (permissions === undefined) return '(hidden)';
  if (permissions === null) return 'none';

  const granted = Object.entries(permissions)
    .filter(([, value]) => value === true)
    .map(([action]) => action);

  return granted.length > 0 ? granted.join(',') : 'none';
}

function parseActions(raw: string): AppUserAction[] {
  const actions = raw
    .split(',')
    .map((action) => action.trim().toLowerCase())
    .filter((action) => action.length > 0);

  if (actions.length === 0) {
    throw new Error(`Specify at least one action: ${APP_USER_ACTIONS.join(', ')}.`);
  }

  for (const action of actions) {
    if (!APP_USER_ACTIONS.includes(action as AppUserAction)) {
      throw new Error(
        `Unknown action "${action}". Valid actions: ${APP_USER_ACTIONS.join(', ')}.`,
      );
    }
  }

  return [...new Set(actions)] as AppUserAction[];
}

function buildMap(actions: AppUserAction[]): PermissionMap {
  return Object.fromEntries(actions.map((action) => [action, true]));
}

export function collectionsCommand(program: Command): void {
  const collections = program
    .command('collections')
    .description('Manage collections');

  collections
    .command('list')
    .description('List collections for an app')
    .requiredOption('-a, --app <id>', 'App ID')
    .option('-l, --limit <n>', 'Limit', '20')
    .option('-s, --skip <n>', 'Skip', '0')
    .action(async (opts) => {
      ensureLoggedIn();

      const res = await apiRequest<PaginatedCollectionsResponse>(
        `/apps/${opts.app}/collections?limit=${opts.limit}&skip=${opts.skip}`
      );

      if (!res.data?.length) {
        console.log('No collections found.');
        return;
      }

      console.table(
        res.data.map((collection) => ({
          id: collection.id,
          name: collection.name,
          app_id: collection.app_id,
          app_users: describePermissions(collection.app_user_permissions),
          public_key: describePermissions(collection.public_key_permissions),
        })),
      );
      console.log(`\nTotal: ${res.meta?.total ?? '-'}`);
    });

  collections
    .command('create')
    .description('Create a collection')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('-n, --name <name>', 'Collection name')
    .option('-d, --description <desc>', 'Description')
    .action(async (opts) => {
      ensureLoggedIn();

      const res = await apiRequest<CollectionResponse>(`/apps/${opts.app}/collections`, {
        method: 'POST',
        body: {
          name: opts.name,
          description: opts.description ?? null,
        },
      });

      if (res.success && res.data) {
        console.log(`Created collection "${res.data.name}" (id: ${res.data.id})`);
        console.log(
          'No caller can reach its records yet. Grant access with: mozia collections permissions',
        );
      }
    });

  collections
    .command('permissions')
    .description('Show or change which callers may reach a collection\'s records')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('-c, --collection <id>', 'Collection ID')
    .option(
      '--app-user <actions>',
      `SET the actions signed-in app users may take, replacing the current set ` +
        `(comma separated: ${APP_USER_ACTIONS.join(',')})`,
    )
    .option('--public-read', 'Let ANY holder of a public app key read this collection (replaces the current setting)')
    .option('--revoke-app-user', 'Remove all app-user access')
    .option('--revoke-public', 'Remove public app-key access')
    .option('-y, --yes', 'Skip the confirmation prompt')
    .action(async (opts) => {
      ensureLoggedIn();

      // Ids are interpolated into the request path, so a value like
      // "1/../../apps/9/collections/3" would retarget the grant at another app's
      // collection after URL normalisation. This is an admin command whose ids get
      // pasted out of tickets; validate them before anything is written.
      const appId = parseId('--app', opts.app);
      const collectionId = parseId('--collection', opts.collection);

      const path = `/apps/${appId}/collections/${collectionId}`;

      if (opts.appUser !== undefined && opts.revokeAppUser) {
        console.error('Choose one of --app-user or --revoke-app-user.');
        process.exit(1);
      }

      if (opts.publicRead && opts.revokePublic) {
        console.error('Choose one of --public-read or --revoke-public.');
        process.exit(1);
      }

      const body: { app_user_permissions?: PermissionMap; public_key_permissions?: PermissionMap } = {};

      if (opts.appUser !== undefined) {
        try {
          body.app_user_permissions = buildMap(parseActions(opts.appUser));
        } catch (error) {
          console.error(error instanceof Error ? error.message : String(error));
          process.exit(1);
        }
      }

      if (opts.revokeAppUser) body.app_user_permissions = null;
      // Only `read` is ever sent: no public key type holds a write capability, and the
      // server rejects a write action here rather than ignoring it.
      if (opts.publicRead) body.public_key_permissions = { read: true };
      if (opts.revokePublic) body.public_key_permissions = null;

      // No flags: report the current state. The CLI could not show this at all before.
      if (Object.keys(body).length === 0) {
        const current = await apiRequest<CollectionResponse>(path);

        console.log(`Collection "${current.data.name}" (id: ${current.data.id})`);
        console.log(`  app users:  ${describePermissions(current.data.app_user_permissions)}`);
        console.log(`  public key: ${describePermissions(current.data.public_key_permissions)}`);
        console.log(
          '\nNothing is granted by default. Use --app-user / --public-read to change it.',
        );
        return;
      }

      if (opts.publicRead && !opts.yes) {
        // The confirmation is what stands between a mistyped id and a world-readable
        // collection, so a person has to give it. Without a terminal nobody can: refuse
        // rather than take an answer from a pipe or be killed mid-prompt.
        if (!process.stdin.isTTY) {
          console.error('--public-read needs confirmation, and there is no terminal to ask on.');
          console.error('Nothing was changed. To grant public read from a script, pass --yes deliberately.');
          process.exit(1);
        }

        const { confirmed } = await inquirer.prompt<{ confirmed: boolean }>([
          {
            type: 'confirm',
            name: 'confirmed',
            message:
              'Public app keys ship inside browsers and app binaries, so anyone can extract one. ' +
              'Every record in this collection without a read ACL becomes world-readable. Continue?',
            default: false,
          },
        ]);

        if (!confirmed) {
          console.log('Aborted. Nothing was changed.');
          return;
        }
      }

      const res = await apiRequest<CollectionResponse>(path, { method: 'PUT', body });

      if (res.success && res.data) {
        console.log(`Updated "${res.data.name}" (id: ${res.data.id})`);
        console.log(`  app users:  ${describePermissions(res.data.app_user_permissions)}`);
        console.log(`  public key: ${describePermissions(res.data.public_key_permissions)}`);
      }
    });
}

/**
 * A canonical positive decimal id, or exit. `Number()` alone also took `0x1`, `1e0`,
 * `1.0` and padded values as ids, and rounded past 2^53 to a different one.
 */
function parseId(flag: string, raw: unknown): number {
  const id = typeof raw === 'string' && /^[1-9][0-9]*$/.test(raw) ? Number(raw) : NaN;

  if (!Number.isSafeInteger(id)) {
    console.error(`${flag} must be a positive whole number, such as 42 (got ${JSON.stringify(raw)}).`);
    process.exit(1);
  }

  return id;
}

function ensureLoggedIn(): void {
  const config = loadConfig();
  if (!config.token) {
    console.error('Not logged in. Run: mozia login');
    process.exit(1);
  }
}
