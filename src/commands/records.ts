import { apiRequest } from '../api.js';
import { loadConfig } from '../config.js';
import type { Command } from 'commander';

interface PaginatedRecordsResponse {
  success: boolean;
  data: Array<{ id: number; data: Record<string, unknown> }>;
  meta?: { total?: number; limit: number; skip: number; next_cursor?: string; prev_cursor?: string } | null;
}

interface RecordResponse {
  success: boolean;
  data: { id: number; data: Record<string, unknown> };
}

export function recordsCommand(program: Command): void {
  const records = program
    .command('records')
    .description('Query and manage records');

  records
    .command('create')
    .description('Create a record in a collection')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('-c, --collection <id>', 'Collection ID')
    .requiredOption('-d, --data <json>', 'Record data (JSON object)')
    .action(async (opts) => {
      ensureLoggedIn();

      let data: Record<string, unknown>;
      try {
        data = JSON.parse(opts.data);
      } catch {
        console.error('Invalid --data JSON');
        process.exit(1);
      }

      const res = await apiRequest<RecordResponse>(
        `/apps/${opts.app}/collections/${opts.collection}/records`,
        {
          method: 'POST',
          body: { data },
        }
      );

      if (res.success && res.data) {
        console.log(JSON.stringify(res.data, null, 2));
      }
    });

  records
    .command('query')
    .description('Query records in a collection')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('-c, --collection <id>', 'Collection ID')
    .option('-l, --limit <n>', 'Limit', '10')
    .option('-s, --skip <n>', 'Skip', '0')
    .option('-w, --where <json>', 'Where clause (JSON)')
    .option('-o, --order <order>', 'Order string, e.g. -createdAt')
    .option('--cursor <cursor>', 'Cursor for pagination')
    .option('--cursor-direction <direction>', 'Cursor direction: after|before', 'after')
    .option('--include-total <value>', 'Whether to include total count: true|false', 'true')
    .action(async (opts) => {
      ensureLoggedIn();

      let path = `/apps/${opts.app}/collections/${opts.collection}/records?limit=${opts.limit}&skip=${opts.skip}`;
      if (opts.where) {
        try {
          const where = JSON.parse(opts.where);
          path += `&where=${encodeURIComponent(JSON.stringify(where))}`;
        } catch {
          console.error('Invalid --where JSON');
          process.exit(1);
        }
      }
      if (opts.order) {
        path += `&order=${encodeURIComponent(opts.order)}`;
      }
      if (opts.cursor) {
        path += `&cursor=${encodeURIComponent(opts.cursor)}`;
        if (opts.cursorDirection) {
          path += `&cursorDirection=${encodeURIComponent(opts.cursorDirection)}`;
        }
      }
      if (String(opts.includeTotal).toLowerCase() === 'false') {
        path += '&includeTotal=false';
      }

      const res = await apiRequest<PaginatedRecordsResponse>(path);

      if (!res.data?.length) {
        console.log('No records found.');
        return;
      }

      console.log(JSON.stringify(res.data, null, 2));
      console.log(
        `\nTotal: ${res.meta?.total ?? '-'} | Next cursor: ${res.meta?.next_cursor ?? '-'} | Prev cursor: ${res.meta?.prev_cursor ?? '-'}`
      );
    });
}

function ensureLoggedIn(): void {
  const config = loadConfig();
  if (!config.token) {
    console.error('Not logged in. Run: mozia login');
    process.exit(1);
  }
}
