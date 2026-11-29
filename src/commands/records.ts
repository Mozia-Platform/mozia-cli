import { apiRequest } from '../api.js';
import { loadConfig } from '../config.js';
import { pageQuery, parseId } from '../validate.js';
import type { Command } from 'commander';

interface PaginatedRecordsResponse {
  success: boolean;
  data: Array<{ id: number; data: Record<string, unknown> }>;
  meta?: { total?: number; limit: number; skip: number; next_cursor?: string; prev_cursor?: string } | null;
}

interface RecordResponse {
  success: boolean;
  /** Core 1.1.2 answers a caller that may write but not read the record with a receipt: no `data`, `readable: false`. */
  data: { id: number; data?: Record<string, unknown>; readable?: false };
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

      const appId = parseId('--app', opts.app);
      const collectionId = parseId('--collection', opts.collection);

      let data: unknown;
      try {
        data = JSON.parse(opts.data);
      } catch {
        console.error('Invalid --data JSON');
        process.exit(1);
      }
      // Core requires `data` to be an object; refuse anything else before sending.
      if (data === null || typeof data !== 'object' || Array.isArray(data)) {
        console.error('--data must be a JSON object, such as \'{"title":"Hello"}\'.');
        process.exit(1);
      }

      const res = await apiRequest<RecordResponse>(
        `/apps/${appId}/collections/${collectionId}/records`,
        {
          method: 'POST',
          body: { data },
        }
      );

      if (res.success && res.data) {
        console.log(JSON.stringify(res.data, null, 2));
        if (res.data.readable === false) {
          // On stderr, so stdout stays the server's JSON for scripts.
          console.error('Created. This account may not read the record, so the server returned only its id and timestamps.');
        }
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

      const appId = parseId('--app', opts.app);
      const collectionId = parseId('--collection', opts.collection);
      const query = pageQuery(opts);

      if (opts.where) {
        try {
          const where = JSON.parse(opts.where);
          query.set('where', JSON.stringify(where));
        } catch {
          console.error('Invalid --where JSON');
          process.exit(1);
        }
      }
      if (opts.order) {
        query.set('order', opts.order);
      }
      if (opts.cursor) {
        if (opts.cursorDirection !== 'after' && opts.cursorDirection !== 'before') {
          console.error(`--cursor-direction must be after or before (got ${JSON.stringify(opts.cursorDirection)}).`);
          process.exit(1);
        }
        query.set('cursor', opts.cursor);
        query.set('cursorDirection', opts.cursorDirection);
      }
      if (String(opts.includeTotal).toLowerCase() === 'false') {
        query.set('includeTotal', 'false');
      }

      const res = await apiRequest<PaginatedRecordsResponse>(
        `/apps/${appId}/collections/${collectionId}/records?${query}`,
      );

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
