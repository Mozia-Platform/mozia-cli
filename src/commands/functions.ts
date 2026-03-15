import { readdirSync, readFileSync } from 'fs';
import { join, extname } from 'path';
import { apiRequest } from '../api.js';
import { loadConfig } from '../config.js';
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

export function functionsCommand(program: Command): void {
  const functions = program
    .command('functions')
    .description('Manage cloud functions');

  functions
    .command('deploy')
    .description('Deploy functions from a local folder')
    .requiredOption('-a, --app <id>', 'App ID')
    .option('-p, --path <dir>', 'Path to functions folder', './functions')
    .action(async (opts) => {
      ensureLoggedIn();

      const path = join(process.cwd(), opts.path);
      const files = readPhpFiles(path);

      if (files.length === 0) {
        console.error(`No .php files found in ${path}`);
        process.exit(1);
      }

      const existing = await apiRequest<FunctionsListResponse>(
        `/apps/${opts.app}/functions`,
      );
      const existingNames = new Set(
        (existing.data ?? []).map((f: FunctionItem) => f.name),
      );

      let created = 0;
      let updated = 0;

      for (const { name, code } of files) {
        try {
          if (existingNames.has(name)) {
            await apiRequest(`/apps/${opts.app}/functions/${encodeURIComponent(name)}`, {
              method: 'PUT',
              body: { code },
            });
            updated++;
            console.log(`  Updated: ${name}`);
          } else {
            await apiRequest(`/apps/${opts.app}/functions`, {
              method: 'POST',
              body: { name, code },
            });
            created++;
            console.log(`  Created: ${name}`);
          }
        } catch (err) {
          console.error(`  Failed ${name}:`, (err as Error).message);
          process.exit(1);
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
