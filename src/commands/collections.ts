import { apiRequest } from '../api.js';
import { loadConfig } from '../config.js';
import type { Command } from 'commander';

interface CollectionResponse {
  success: boolean;
  data: { id: number; name: string; app_id: number };
}

interface PaginatedCollectionsResponse {
  success: boolean;
  data: Array<{ id: number; name: string; app_id: number }>;
  meta: { total: number; limit: number; skip: number };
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
        })),
      );
      console.log(`\nTotal: ${res.meta.total}`);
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
