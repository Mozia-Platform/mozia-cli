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
import { functionCommand } from './commands/function-runtime.js';
import { keysCommand } from './commands/keys.js';
import { webhooksCommand } from './commands/webhooks.js';
import { lifecycleHooksCommand } from './commands/lifecycle-hooks.js';
import { ApiError, NetworkError, describeRetryAfter } from './api.js';
import { CredentialStorageError } from './config.js';
import { redact } from './redact.js';
import { readFileSync } from 'node:fs';

// Read the version from the manifest rather than repeating it here. The literal
// that used to live below said 0.1.0 while package.json said 0.2.0, so `mozia
// --version` would have misreported a published build. dist/index.js sits one
// directory below the package root, so '../package.json' resolves from the
// installed package either way.
const { version } = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as { version: string };

const program = new Command();

program
  .name('mozia')
  .description('Mozia Platform CLI')
  .version(version);

loginCommand(program);
logoutCommand(program);
configCommand(program);
appsCommand(program);
collectionsCommand(program);
recordsCommand(program);
keysCommand(program);
pushCommand(program);
webhooksCommand(program);
lifecycleHooksCommand(program);
functionsCommand(program);
functionCommand(program);

// Exit codes: 0 done; 1 refused (by Core, or locally for invalid input); 3 the server could
// not be reached; 4 credentials could not be stored or read safely. Every message passes
// through redact(), so a token never reaches the terminal even if a server echoes it.
program.parseAsync().catch((err: unknown) => {
  if (err instanceof ApiError) {
    const detail = [`HTTP ${err.status}`, err.code].filter(Boolean).join(', ');
    console.error(redact(`${err.message} (${detail})`));

    // Validation failures carry the per-field reason, which is the whole of the
    // information — "Validation failed." on its own tells an operator nothing.
    if (err.errors) {
      for (const [field, messages] of Object.entries(err.errors)) {
        for (const message of Array.isArray(messages) ? messages : [messages]) {
          console.error(redact(`  ${field}: ${String(message)}`));
        }
      }
    }

    if (err.hint) {
      console.error(redact(err.hint));
    }

    if (err.status === 401 && err.code !== 'TWO_FACTOR_REQUIRED') {
      // An expired token and a revoked one look the same to the client; neither is shown.
      console.error('Your login expired or was revoked. Run: mozia login');
    }
    const retry = err.status === 429 ? describeRetryAfter(err.retryAfter) : undefined;
    if (retry) {
      console.error(retry);
    }
    if (err.code === 'PUSH_UNAVAILABLE') {
      console.error('Push is not available for this app: no enabled, configured provider for the target (or this server does not provide Push). Nothing was sent.');
    }
    if (err.code === 'CLOUD_CODE_DISABLED') {
      console.error('This feature is not available on this Mozia server (Mozia Core 1.0 does not provide it). Nothing was changed.');
    }
    process.exit(err.exitCode);
  }

  if (err instanceof NetworkError || err instanceof CredentialStorageError) {
    console.error(redact(err.message));
    process.exit(err.exitCode);
  }

  // Anything else is a bug or an environment problem: one line, the stack only on request.
  const message = err instanceof Error ? err.message : String(err);
  console.error(redact(`Error: ${message}`));
  if (process.env.MOZIA_DEBUG && err instanceof Error && err.stack) {
    console.error(redact(err.stack));
  }
  process.exit(1);
});
