import { readdirSync, readFileSync } from 'fs';
import { join, extname, resolve } from 'path';
import { apiRequest } from '../api.js';
import { loadConfig } from '../config.js';
import { parseId } from '../validate.js';
import type { Command } from 'commander';

interface FunctionItem {
  id: number;
  name: string;
  runtime: string;
  active: boolean;
}

interface FunctionsListResponse {
  success: boolean;
  data: FunctionItem[];
}

const UNAVAILABLE =
  '\nNot available on Mozia Core 1.0: Cloud Code is disabled. With the dashboard login this CLI\n' +
  'uses, creating or updating a function answers 503 CLOUD_CODE_DISABLED and nothing is stored\n' +
  '(a REST key is refused earlier, with 403). On Core 1.0 deploy exits 1.';

export function functionsCommand(program: Command): void {
  const functions = program
    .command('functions')
    .description('Manage cloud functions (not available on Mozia Core 1.0)')
    .addHelpText('after', UNAVAILABLE);

  functions
    .command('deploy')
    .description('Deploy functions from a local folder (not available on Mozia Core 1.0: 503 CLOUD_CODE_DISABLED)')
    .requiredOption('-a, --app <id>', 'App ID')
    .option('-p, --path <dir>', 'Path to functions folder (absolute, or relative to the current directory)', './functions')
    .addHelpText('after', UNAVAILABLE)
    .action(async (opts) => {
      ensureLoggedIn();

      const appId = parseId('--app', opts.app);
      // resolve(), not join(cwd, …): an absolute --path must be used as given.
      const path = resolve(process.cwd(), opts.path);
      const files = readPhpFiles(path);

      if (files.length === 0) {
        console.error(`No .php files found in ${path}`);
        process.exit(1);
      }

      const existing = await apiRequest<FunctionsListResponse>(
        `/apps/${appId}/functions`,
      );
      const existingNames = new Set(
        (existing.data ?? []).map((f: FunctionItem) => f.name),
      );

      let created = 0;
      let updated = 0;

      for (const { name, code } of files) {
        try {
          if (existingNames.has(name)) {
            await apiRequest(`/apps/${appId}/functions/${encodeURIComponent(name)}`, {
              method: 'PUT',
              body: { code },
            });
            updated++;
            console.log(`  Updated: ${name}`);
          } else {
            await apiRequest(`/apps/${appId}/functions`, {
              method: 'POST',
              body: { name, code },
            });
            created++;
            console.log(`  Created: ${name}`);
          }
        } catch (err) {
          // The top-level handler prints Core's message, HTTP status and code.
          console.error(`  Failed ${name}:`);
          throw err;
        }
      }

      console.log(`\nDeployed ${created + updated} functions (${created} created, ${updated} updated)`);
    });
}

function readPhpFiles(dir: string): Array<{ name: string; code: string }> {
  try {
    const entries = readdirSync(dir, { withFileTypes: true });
    const result: Array<{ name: string; code: string }> = [];

    for (const entry of entries) {
      const fullPath = join(dir, entry.name);

      if (entry.isDirectory()) {
        result.push(...readPhpFiles(fullPath));
      } else if (entry.isFile() && extname(entry.name) === '.php') {
        const name = entry.name.slice(0, -4);
        const code = readFileSync(fullPath, 'utf-8');
        result.push({ name, code });
      }
    }

    return result;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw err;
  }
}

function ensureLoggedIn(): void {
  const config = loadConfig();
  if (!config.token) {
    console.error('Not logged in. Run: mozia login');
    process.exit(1);
  }
}
