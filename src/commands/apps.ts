import { apiRequest } from '../api.js';
import { loadConfig } from '../config.js';
import { APP_TEMPLATES, findAppTemplate } from '../templates.js';
import { pageQuery } from '../validate.js';
import { issuedKeys, isSecretKey, printInitialKeys } from '../keyOutput.js';
import type { Command } from 'commander';

interface PaginatedResponse<T> {
  success: boolean;
  data: T[];
  meta?: { total: number; limit: number; skip: number } | null;
}

interface AppItem {
  id: number;
  name: string;
  slug: string;
  description?: string;
}

interface AppResponse {
  success: boolean;
  // Core with one-time key provisioning adds initial_keys (raw values, returned only here)
  // and a warning; Core 1.0.x sends neither.
  data: AppItem & { initial_keys?: unknown; warning?: string };
}

interface CollectionResponse {
  success: boolean;
  data: { id: number; name: string; app_id: number };
}

export function appsCommand(program: Command): void {
  const apps = program
    .command('apps')
    .description('Manage apps');

  apps
    .command('list')
    .description('List your apps')
    .option('-l, --limit <n>', 'Limit', '20')
    .option('-s, --skip <n>', 'Skip', '0')
    .action(async (opts) => {
      ensureLoggedIn();

      const res = await apiRequest<PaginatedResponse<AppItem>>(`/apps?${pageQuery(opts)}`);

      if (!res.data?.length) {
        console.log('No apps found.');
        return;
      }

      console.table(
        res.data.map((a) => ({
          id: a.id,
          name: a.name,
          slug: a.slug,
          description: a.description ?? '-',
        })),
      );
      console.log(`Total: ${res.meta?.total ?? '-'}`);
    });

  apps
    .command('create')
    .description('Create an app, optionally seeded from a template')
    .requiredOption('-n, --name <name>', 'App name')
    .option('-d, --description <desc>', 'App description')
    .option(
      '-t, --template <template>',
      `Template preset: ${APP_TEMPLATES.map((template) => template.id).join(', ')}`,
      'blank',
    )
    .option('--with-server-key', 'Also issue a secret server key (rest_api_key); it is shown once', false)
    .action(async (opts) => {
      ensureLoggedIn();

      const template = findAppTemplate(opts.template);

      if (!template) {
        console.error(
          `Unknown template "${opts.template}". Supported templates: ${APP_TEMPLATES.map((item) => item.id).join(', ')}`
        );
        process.exit(1);
      }

      const body: Record<string, unknown> = {
        name: opts.name,
        description: opts.description ?? null,
      };
      // Only when asked: Core 1.0.x ignores the field, and a default request stays as it was.
      if (opts.withServerKey) {
        body.with_server_key = true;
      }

      const appResponse = await apiRequest<AppResponse>('/apps', {
        method: 'POST',
        body,
      });
      const appId = appResponse.data.id;

      console.log(`Created app "${appResponse.data.name}" (id: ${appId})`);
      console.log(`Slug: ${appResponse.data.slug}`);

      // The keys are printed before any collection is created: their values are returned
      // only in this response, so a failure below must not lose them.
      const keys = issuedKeys(appResponse.data.initial_keys);
      if (keys.length > 0) {
        printInitialKeys(keys);
      } else {
        process.stderr.write(
          `This server did not return a key; create one with: mozia keys create --app ${appId} --type client_key\n`,
        );
      }

      const createdCollections: Array<{ id: number; name: string }> = [];

      for (const collectionName of template.collections) {
        const collectionResponse = await apiRequest<CollectionResponse>(
          `/apps/${appId}/collections`,
          {
            method: 'POST',
            body: {
              name: collectionName,
            },
          },
        );

        createdCollections.push({
          id: collectionResponse.data.id,
          name: collectionResponse.data.name,
        });
      }

      console.log(`Template: ${template.name}`);

      if (keys.some(({ key }) => !isSecretKey(key))) {
        console.log('SDK: use the public client key above as the SDK appKey (X-Mozia-App-Key header).');
      }

      if (createdCollections.length > 0) {
        console.table(createdCollections);
        console.log(
          `Next: mozia collections permissions --app ${appId} --collection ${createdCollections[0].id} --app-user create,read`
        );
        console.log(
          `Then: mozia records create --app ${appId} --collection ${createdCollections[0].id} --data '{"title":"Hello Mozia"}'`
        );
      } else {
        console.log('Collections: none');
        console.log(
          `Next: mozia collections create --app ${appId} --name posts`
        );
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
