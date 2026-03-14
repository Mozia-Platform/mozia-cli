import { apiRequest } from '../api.js';
import { loadConfig } from '../config.js';
import type { Command } from 'commander';

interface PaginatedResponse<T> {
  success: boolean;
  data: T[];
  meta: { total: number; limit: number; offset: number };
}

interface AppItem {
  id: number;
  name: string;
  slug: string;
  description?: string;
}

export function appsCommand(program: Command): void {
  const apps = program
    .command('apps')
    .description('Manage apps');

  apps
    .command('list')
    .description('List your apps')
    .option('-l, --limit <n>', 'Limit', '20')
    .option('-o, --offset <n>', 'Offset', '0')
    .action(async (opts) => {
      ensureLoggedIn();

      const res = await apiRequest<PaginatedResponse<AppItem>>(
        `/apps?limit=${opts.limit}&offset=${opts.offset}`,
      );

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
      console.log(`Total: ${res.meta.total}`);
    });
}

function ensureLoggedIn(): void {
  const config = loadConfig();
  if (!config.token) {
    console.error('Not logged in. Run: mozia login');
    process.exit(1);
  }
}
