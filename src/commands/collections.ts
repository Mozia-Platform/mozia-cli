import { readFileSync } from 'node:fs';
import { apiRequest } from '../api.js';
import { loadConfig } from '../config.js';
import { pageQuery, parseId } from '../validate.js';
import type { Command } from 'commander';

/**
 * Reads a JSON collection-config file and returns its top-level keys. Core's collection
 * create/update requests accept `schema`, `access_policy` (Core 1.7.0+, BETA parent-derived
 * authorization), `app_user_permissions` and `public_key_permissions`; a config file is the
 * only way to set them from the CLI. The file must be a JSON object; its keys are passed
 * through verbatim and validated server-side (a malformed `access_policy` is refused 422 with
 * the field error surfaced).
 */
function readConfigFile(path: string): Record<string, unknown> {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    throw new Error(
      `Cannot read config file "${path}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Config file "${path}" is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Config file "${path}" must contain a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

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

      const appId = parseId('--app', opts.app);
      const res = await apiRequest<PaginatedCollectionsResponse>(
        `/apps/${appId}/collections?${pageQuery(opts)}`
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
    .option(
      '--config <file>',
      'Path to a JSON file merged into the request ' +
        '(schema, access_policy, app_user_permissions, public_key_permissions)',
    )
    .action(async (opts) => {
      ensureLoggedIn();

      const appId = parseId('--app', opts.app);

      // Config-file keys are a base the explicit --name/--description flags override, so the
      // required name always wins and a stray "name" in the file cannot retarget the create.
      let body: Record<string, unknown> = { description: null };
      if (opts.config !== undefined) {
        try {
          body = { ...body, ...readConfigFile(opts.config) };
        } catch (error) {
          console.error(error instanceof Error ? error.message : String(error));
          process.exit(1);
        }
      }
      body.name = opts.name;
      if (opts.description !== undefined) body.description = opts.description;

      const res = await apiRequest<CollectionResponse>(`/apps/${appId}/collections`, {
        method: 'POST',
        body,
      });

      if (res.success && res.data) {
        console.log(`Created collection "${res.data.name}" (id: ${res.data.id})`);
        console.log(
          'No caller can reach its records yet. Grant access with: mozia collections permissions',
        );
      }
    });

  collections
    .command('update')
    .description('Update a collection\'s config (schema, access_policy, description)')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('-c, --collection <id>', 'Collection ID')
    .option('-n, --name <name>', 'New collection name')
    .option('-d, --description <desc>', 'New description')
    .option(
      '--config <file>',
      'Path to a JSON file merged into the request ' +
        '(schema, access_policy, app_user_permissions, public_key_permissions)',
    )
    .action(async (opts) => {
      ensureLoggedIn();

      // Ids are interpolated into the request path; parseId exits on a non-positive value so a
      // crafted id cannot retarget another app's collection after URL normalisation.
      const appId = parseId('--app', opts.app);
      const collectionId = parseId('--collection', opts.collection);

      let body: Record<string, unknown> = {};
      if (opts.config !== undefined) {
        try {
          body = { ...readConfigFile(opts.config) };
        } catch (error) {
          console.error(error instanceof Error ? error.message : String(error));
          process.exit(1);
        }
      }
      if (opts.name !== undefined) body.name = opts.name;
      if (opts.description !== undefined) body.description = opts.description;

      if (Object.keys(body).length === 0) {
        console.error('Nothing to update. Pass --config, --name or --description.');
        process.exit(1);
      }

      const res = await apiRequest<CollectionResponse>(
        `/apps/${appId}/collections/${collectionId}`,
        { method: 'PUT', body },
      );

      if (res.success && res.data) {
        console.log(`Updated collection "${res.data.name}" (id: ${res.data.id})`);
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

      // Ids are interpolated into the request path; see validate.ts.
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

        const { default: inquirer } = await import('inquirer');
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

function ensureLoggedIn(): void {
  const config = loadConfig();
  if (!config.token) {
    console.error('Not logged in. Run: mozia login');
    process.exit(1);
  }
}
