#!/usr/bin/env node

import { Command } from 'commander';
import { loginCommand } from './commands/login.js';
import { logoutCommand } from './commands/logout.js';
import { configCommand } from './commands/config.js';
import { appsCommand } from './commands/apps.js';
import { collectionsCommand } from './commands/collections.js';
import { recordsCommand } from './commands/records.js';
import { pushCommand } from './commands/push.js';
import { functionsCommand } from './commands/functions.js';
import { keysCommand } from './commands/keys.js';
import { ApiError } from './api.js';

const program = new Command();

program
  .name('mozia')
  .description('Mozia Platform CLI')
  .version('0.1.0');

loginCommand(program);
logoutCommand(program);
configCommand(program);
appsCommand(program);
collectionsCommand(program);
recordsCommand(program);
keysCommand(program);
pushCommand(program);
functionsCommand(program);

program.parseAsync().catch((err: unknown) => {
  if (err instanceof ApiError) {
    console.error(err.message);

    // Validation failures carry the per-field reason, which is the whole of the
    // information — "Validation failed." on its own tells an operator nothing.
    if (err.errors) {
      for (const [field, messages] of Object.entries(err.errors)) {
        for (const message of messages) {
          console.error(`  ${field}: ${message}`);
        }
      }
    }

    if (err.status === 401) {
      console.error('Run: mozia login');
    }
    process.exit(1);
  }
  throw err;
});
