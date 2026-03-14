import { apiRequest } from '../api.js';
import { loadConfig } from '../config.js';
import type { Command } from 'commander';

interface CollectionResponse {
  success: boolean;
  data: { id: number; name: string; app_id: number };
}

export function collectionsCommand(program: Command): void {
  const collections = program
    .command('collections')
    .description('Manage collections');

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
