import { apiRequest } from '../api.js';
import { loadConfig } from '../config.js';
import { APP_TEMPLATES, findAppTemplate } from '../templates.js';
import { pageQuery } from '../validate.js';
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
  data: AppItem;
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
    .action(async (opts) => {
      ensureLoggedIn();

      const template = findAppTemplate(opts.template);

      if (!template) {
        console.error(
          `Unknown template "${opts.template}". Supported templates: ${APP_TEMPLATES.map((item) => item.id).join(', ')}`
        );
        process.exit(1);
      }

      const appResponse = await apiRequest<AppResponse>('/apps', {
        method: 'POST',
        body: {
          name: opts.name,
          description: opts.description ?? null,
        },
      });

      const createdCollections: Array<{ id: number; name: string }> = [];

      for (const collectionName of template.collections) {
        const collectionResponse = await apiRequest<CollectionResponse>(
          `/apps/${appResponse.data.id}/collections`,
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

      console.log(`Created app "${appResponse.data.name}" (id: ${appResponse.data.id})`);
      console.log(`Slug: ${appResponse.data.slug}`);
      console.log(`Template: ${template.name}`);

      if (createdCollections.length > 0) {
        console.table(createdCollections);
        console.log(
          `Next: mozia keys create --app ${appResponse.data.id} --type rest_api_key`
        );
        console.log(
          `Then: mozia records create --app ${appResponse.data.id} --collection ${createdCollections[0].id} --data '{"title":"Hello Mozia"}'`
        );
      } else {
        console.log('Collections: none');
        console.log(
          `Next: mozia collections create --app ${appResponse.data.id} --name posts`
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
