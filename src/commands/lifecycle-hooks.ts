import { ApiError, apiRequest } from '../api.js';
import { loadConfig } from '../config.js';
import { registerSecret } from '../redact.js';
import { pageQuery, parseCount, parseId } from '../validate.js';
import type { Command } from 'commander';

// Lifecycle-hook management (Mozia Core 1.5.0). This is the privileged, server-side admin surface,
// mirroring the webhooks command group: it reuses the existing login credential (Bearer token in
// ~/.mozia/config.json) that every other command uses — there is no second auth mechanism. Core
// gates these endpoints by the `lifecycle_hooks.read` capability / ability (reads) and the
// `lifecycle_hooks.manage` capability / ability (writes). The signing secret is server-generated
// and revealed exactly once, at create and rotate-secret; it is never present in
// list/show/executions output, never stored in CLI config, and never echoed in an error
// (registerSecret removes it from any diagnostic that might repeat it).

// --- Supported events (contract §1 — the eight deterministic lifecycle events) -------------

const SUPPORTED_EVENTS = [
  'beforeCreate',
  'afterCreate',
  'beforeUpdate',
  'afterUpdate',
  'beforeDelete',
  'afterDelete',
  'beforeSave',
  'afterSave',
] as const;

// --- Shared response shapes (contract §2 safe fields) -------------------------------------

/** The hook object. The signing secret is never present (Core encrypts it / marks it hidden). */
interface Hook {
  id: number;
  app_id: number;
  collection_id: number | null;
  event: string;
  phase: string;
  url: string;
  active: boolean;
  priority: number;
  timeout_ms: number | null;
  transform_allowed: boolean;
  description: string | null;
  secret_version: number;
  created_at: string | null;
  updated_at: string | null;
}

/** An execution history record. */
interface Execution {
  id: number;
  hook_id: number | null;
  app_id: number;
  event: string;
  phase: string;
  url: string;
  record_id: string | null;
  outcome: string;
  status_code: number | null;
  duration_ms: number | null;
  attempt: number;
  error_reason: string | null;
  correlation_id: string;
  created_at: string | null;
}

interface HookListResponse {
  success: boolean;
  data: Hook[];
  meta?: { limit: number; skip: number; total: number } | null;
}

interface HookResponse {
  success: boolean;
  data: Hook;
}

interface CreateResponse {
  success: boolean;
  data: { hook: Hook; secret: string };
}

interface RotateResponse {
  success: boolean;
  data: { secret: string; secret_version: number };
}

interface ExecutionListResponse {
  success: boolean;
  data: Execution[];
  meta?: { limit: number; skip: number; total: number } | null;
}

/** The synthetic test result (POST /{hook}/test → 202). It records an execution but writes no record. */
interface TestResult {
  outcome: string;
  status_code: number | null;
  duration_ms: number | null;
  correlation_id: string;
  error_reason: string | null;
  execution_id: number;
}

interface TestResponse {
  success: boolean;
  data: { result: TestResult };
}

// --- Small local helpers ------------------------------------------------------------------

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function ensureLoggedIn(): void {
  const config = loadConfig();
  if (!config.token) {
    console.error('Not logged in. Run: mozia login');
    process.exit(1);
  }
}

/** A table cell: '-' for a missing, null or empty field, never "undefined" or "null". */
function cell(value: unknown): string {
  if (value === undefined || value === null || value === '') return '-';
  if (Array.isArray(value)) return value.length ? value.join(', ') : '-';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/**
 * The event for a create/update. It must be one Core actually fires; an unknown value is refused
 * here rather than sent, so a typo like `beforecreate` fails with the supported list instead of a
 * bare 422.
 */
function parseEvent(raw: string): string {
  if (!SUPPORTED_EVENTS.includes(raw as (typeof SUPPORTED_EVENTS)[number])) {
    fail(`Unsupported event type: ${raw}. Supported events: ${SUPPORTED_EVENTS.join(', ')}.`);
  }
  return raw;
}

/**
 * A lifecycle-hook delivery URL. Core requires HTTPS (shared SSRF policy with webhooks; a blocked
 * host answers 422); the scheme and length are checked here so an obvious mistake fails before a
 * request, matching the contract's §4 rules.
 */
function parseHookUrl(raw: string): string {
  const url = raw.trim();
  if (url === '') fail('--url must not be empty.');
  if (url.length > 2048) fail('--url must be at most 2048 characters.');
  if (!url.startsWith('https://')) {
    fail('--url must start with https:// — Core delivers lifecycle hooks over HTTPS only.');
  }
  return url;
}

/** One of 'true' | 'false', or exit. */
function parseBool(flag: string, raw: unknown): boolean {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  fail(`${flag} must be 'true' or 'false' (got ${JSON.stringify(raw)}).`);
}

/** A 403 on a lifecycle-hook endpoint means the login lacks the required capability/ability. */
function annotateForbidden(error: unknown, appId: number, action: 'view' | 'manage'): void {
  if (error instanceof ApiError && error.status === 403) {
    const need =
      action === 'view'
        ? 'the lifecycle_hooks.read capability'
        : 'the lifecycle_hooks.manage capability';
    error.hint =
      `This needs ${need} on app ${appId}. ` +
      'Ask an app owner or admin to grant it, or to make the change for you.';
  }
}

function printHook(hook: Hook): void {
  // The signing secret is never part of this object; printing it in full is safe.
  console.log(JSON.stringify(hook, null, 2));
}


// --- Command registration -----------------------------------------------------------------

const AVAILABILITY_NOTE =
  '\nRequires Mozia Core 1.5.0 lifecycle hooks. The signing secret is shown once, at create and\n' +
  `rotate-secret, and never again. Supported events: ${SUPPORTED_EVENTS.join(', ')}.`;

export function lifecycleHooksCommand(program: Command): void {
  const hook = program
    .command('lifecycle-hook')
    .description('Manage lifecycle hooks and inspect their executions')
    .addHelpText('after', AVAILABILITY_NOTE);

  registerHooks(hook);
  registerExecutions(hook);
}

function registerHooks(hook: Command): void {
  hook
    .command('list')
    .description('List lifecycle hooks for an app (never shows the signing secret)')
    .requiredOption('-a, --app <id>', 'App ID')
    .option('-l, --limit <n>', 'Limit', '25')
    .option('-s, --skip <n>', 'Skip', '0')
    .action(async (opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      const query = pageQuery(opts);

      let response: HookListResponse;
      try {
        response = await apiRequest<HookListResponse>(`/apps/${appId}/lifecycle-hooks?${query.toString()}`);
      } catch (error) {
        annotateForbidden(error, appId, 'view');
        throw error;
      }

      if (!response.data?.length) {
        console.log('No lifecycle hooks found.');
        return;
      }

      console.table(
        response.data.map((h) => ({
          id: h.id,
          event: cell(h.event),
          phase: cell(h.phase),
          url: cell(h.url),
          collection_id: cell(h.collection_id),
          active: h.active === true,
          priority: cell(h.priority),
          transform_allowed: h.transform_allowed === true,
          created_at: cell(h.created_at),
        })),
      );
      console.log(`Total: ${response.meta?.total ?? '-'}`);
    });

  hook
    .command('show')
    .description('Show one lifecycle hook (never shows the signing secret)')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('-i, --id <id>', 'Lifecycle hook ID')
    .action(async (opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      const hookId = parseId('--id', opts.id);
      let response: HookResponse;
      try {
        response = await apiRequest<HookResponse>(`/apps/${appId}/lifecycle-hooks/${hookId}`);
      } catch (error) {
        annotateForbidden(error, appId, 'view');
        throw error;
      }
      printHook(response.data);
    });

  hook
    .command('create')
    .description('Create a lifecycle hook (its signing secret is shown once)')
    .requiredOption('-a, --app <id>', 'App ID')
    .option('-u, --url <url>', 'Delivery URL (https:// only) — for a URL target')
    .option('--target-function <id>', 'Invoke this function instead of a URL (Core 1.6.0; after-events only)')
    .requiredOption('-e, --event <type>', `Event to fire on (${SUPPORTED_EVENTS.join(', ')})`)
    .option('-c, --collection <id>', 'Scope the hook to one collection in this app (default: all collections)')
    .option('-p, --priority <n>', 'Ordering within the event (lower runs first; default 0)')
    .option('-t, --timeout <ms>', 'Per-hook timeout in milliseconds (default: server config)')
    .option('--transform <bool>', 'Before only: allow an allow-response to rewrite the write payload (true/false)')
    .option('-d, --description <text>', 'Human description')
    .action(async (opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      const event = parseEvent(opts.event);

      const body: Record<string, unknown> = { event };
      if (opts.targetFunction !== undefined) {
        // A function target (Core 1.6.0 M4): no URL; invoke the function (after-events only).
        if (opts.url !== undefined) fail('Pass either --url or --target-function, not both.');
        body.target_kind = 'function';
        body.target_function_id = parseId('--target-function', opts.targetFunction);
      } else {
        if (opts.url === undefined) fail('Provide --url (a https:// delivery URL) or --target-function.');
        body.url = parseHookUrl(opts.url);
      }
      if (opts.collection !== undefined) body.collection_id = parseId('--collection', opts.collection);
      if (opts.priority !== undefined) body.priority = parseCount('--priority', opts.priority, 0);
      if (opts.timeout !== undefined) body.timeout_ms = parseCount('--timeout', opts.timeout, 1);
      if (opts.transform !== undefined) body.transform_allowed = parseBool('--transform', opts.transform);
      if (opts.description !== undefined) body.description = opts.description;

      let response: CreateResponse;
      try {
        response = await apiRequest<CreateResponse>(`/apps/${appId}/lifecycle-hooks`, { method: 'POST', body });
      } catch (error) {
        annotateForbidden(error, appId, 'manage');
        throw error;
      }

      const { hook: created, secret } = response.data;
      // Register the secret before printing anything else, so it can never reach a later error
      // diagnostic. It is still printed once, on purpose, on the dedicated line below.
      registerSecret(secret);

      console.log(`Created lifecycle hook ${created.id} on app ${appId}.`);
      printHook(created);
      console.log(`Signing secret: ${secret}`);
      console.log('This is the only time the signing secret is shown. Store it now; it cannot be retrieved later.');
      console.log('Your receiver verifies the Mozia-Hook-Signature header with it (HMAC-SHA256 over "{timestamp}.{rawBody}").');
    });

  hook
    .command('update')
    .description('Update a lifecycle hook (partial; event and collection are fixed; the secret is never changed here)')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('-i, --id <id>', 'Lifecycle hook ID')
    .option('-u, --url <url>', 'New delivery URL (https:// only; keeps the same secret)')
    .option('--active <bool>', 'Activate or deactivate the hook (true or false)')
    .option('-p, --priority <n>', 'Ordering within the event (lower runs first)')
    .option('-t, --timeout <ms>', 'Per-hook timeout in milliseconds')
    .option('--clear-timeout', 'Clear the per-hook timeout (use the server config default)')
    .option('--transform <bool>', 'Before only: allow an allow-response to rewrite the write payload (true/false)')
    .option('-d, --description <text>', 'Human description')
    .action(async (opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      const hookId = parseId('--id', opts.id);

      if (opts.timeout !== undefined && opts.clearTimeout) {
        fail('Choose one of --timeout or --clear-timeout.');
      }

      const body: Record<string, unknown> = {};
      if (opts.url !== undefined) body.url = parseHookUrl(opts.url);
      if (opts.active !== undefined) body.active = parseBool('--active', opts.active);
      if (opts.priority !== undefined) body.priority = parseCount('--priority', opts.priority, 0);
      if (opts.timeout !== undefined) body.timeout_ms = parseCount('--timeout', opts.timeout, 1);
      if (opts.clearTimeout) body.timeout_ms = null;
      if (opts.transform !== undefined) body.transform_allowed = parseBool('--transform', opts.transform);
      if (opts.description !== undefined) body.description = opts.description;

      if (Object.keys(body).length === 0) {
        fail('Nothing to update. Pass at least one of --url, --active, --priority, --timeout, --clear-timeout, --transform or --description.');
      }

      let response: HookResponse;
      try {
        response = await apiRequest<HookResponse>(`/apps/${appId}/lifecycle-hooks/${hookId}`, { method: 'PATCH', body });
      } catch (error) {
        annotateForbidden(error, appId, 'manage');
        throw error;
      }
      console.log(`Updated lifecycle hook ${hookId} on app ${appId}.`);
      printHook(response.data);
    });

  hook
    .command('activate')
    .description('Activate a lifecycle hook')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('-i, --id <id>', 'Lifecycle hook ID')
    .action((opts) => setActive(opts, true));

  hook
    .command('deactivate')
    .description('Deactivate a lifecycle hook')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('-i, --id <id>', 'Lifecycle hook ID')
    .action((opts) => setActive(opts, false));

  hook
    .command('rotate-secret')
    .description('Rotate a hook\'s signing secret (the new secret is shown once)')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('-i, --id <id>', 'Lifecycle hook ID')
    .action(async (opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      const hookId = parseId('--id', opts.id);

      let response: RotateResponse;
      try {
        response = await apiRequest<RotateResponse>(`/apps/${appId}/lifecycle-hooks/${hookId}/rotate-secret`, { method: 'POST' });
      } catch (error) {
        annotateForbidden(error, appId, 'manage');
        throw error;
      }

      const { secret, secret_version } = response.data;
      registerSecret(secret);
      console.log(`Rotated the signing secret for lifecycle hook ${hookId} on app ${appId} (secret version ${secret_version}).`);
      console.log(`Signing secret: ${secret}`);
      console.log('This is the only time the new signing secret is shown. Update your receiver to it now; new requests are signed with it.');
    });

  hook
    .command('delete')
    .description('Delete a lifecycle hook (stops it firing; execution history is retained)')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('-i, --id <id>', 'Lifecycle hook ID')
    .option('-y, --yes', 'Skip the confirmation prompt')
    .action(async (opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      const hookId = parseId('--id', opts.id);

      if (!opts.yes) {
        // Deleting a hook stops it firing and cannot be undone from the CLI, so a person confirms
        // it. Without a terminal nobody can: refuse rather than take an answer from a pipe or be
        // killed mid-prompt. A script passes --yes deliberately.
        if (!process.stdin.isTTY) {
          console.error('Deleting a lifecycle hook needs confirmation, and there is no terminal to ask on.');
          console.error('Nothing was changed. To delete from a script, pass --yes deliberately.');
          process.exit(1);
        }
        const { default: inquirer } = await import('inquirer');
        const { confirmed } = await inquirer.prompt<{ confirmed: boolean }>([
          {
            type: 'confirm',
            name: 'confirmed',
            message: `Delete lifecycle hook ${hookId} on app ${appId}? It stops firing and this cannot be undone here.`,
            default: false,
          },
        ]);
        if (!confirmed) {
          console.log('Aborted. Nothing was changed.');
          return;
        }
      }

      let response: { success: boolean; message?: string };
      try {
        response = await apiRequest<{ success: boolean; message?: string }>(`/apps/${appId}/lifecycle-hooks/${hookId}`, { method: 'DELETE' });
      } catch (error) {
        annotateForbidden(error, appId, 'manage');
        throw error;
      }
      console.log(response.message ?? `Deleted lifecycle hook ${hookId} from app ${appId}.`);
    });

  hook
    .command('test')
    .description('Send a synthetic signed test request to a hook and record an execution (no record is written)')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('-i, --id <id>', 'Lifecycle hook ID')
    .action(async (opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      const hookId = parseId('--id', opts.id);
      let response: TestResponse;
      try {
        response = await apiRequest<TestResponse>(`/apps/${appId}/lifecycle-hooks/${hookId}/test`, { method: 'POST' });
      } catch (error) {
        annotateForbidden(error, appId, 'manage');
        throw error;
      }
      console.log(`Sent a test request for lifecycle hook ${hookId} on app ${appId} (no record was written).`);
      console.log(JSON.stringify(response.data.result, null, 2));
    });
}

async function setActive(opts: { app: string; id: string }, active: boolean): Promise<void> {
  ensureLoggedIn();
  const appId = parseId('--app', opts.app);
  const hookId = parseId('--id', opts.id);
  const segment = active ? 'activate' : 'deactivate';
  let response: HookResponse;
  try {
    response = await apiRequest<HookResponse>(`/apps/${appId}/lifecycle-hooks/${hookId}/${segment}`, { method: 'POST' });
  } catch (error) {
    annotateForbidden(error, appId, 'manage');
    throw error;
  }
  console.log(`${active ? 'Activated' : 'Deactivated'} lifecycle hook ${hookId} on app ${appId}.`);
  printHook(response.data);
}

function registerExecutions(hook: Command): void {
  hook
    .command('executions')
    .description('List a hook\'s execution history and diagnostics')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('-i, --id <id>', 'Lifecycle hook ID')
    .option('-l, --limit <n>', 'Limit', '25')
    .option('-s, --skip <n>', 'Skip', '0')
    .action(async (opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      const hookId = parseId('--id', opts.id);
      const query = pageQuery(opts);

      let response: ExecutionListResponse;
      try {
        response = await apiRequest<ExecutionListResponse>(`/apps/${appId}/lifecycle-hooks/${hookId}/executions?${query.toString()}`);
      } catch (error) {
        annotateForbidden(error, appId, 'view');
        throw error;
      }

      if (!response.data?.length) {
        console.log('No executions found.');
        return;
      }

      console.table(
        response.data.map((e) => ({
          id: e.id,
          event: cell(e.event),
          phase: cell(e.phase),
          outcome: cell(e.outcome),
          status_code: cell(e.status_code),
          duration_ms: cell(e.duration_ms),
          attempt: cell(e.attempt),
          correlation_id: cell(e.correlation_id),
          created_at: cell(e.created_at),
        })),
      );
      console.log(`Total: ${response.meta?.total ?? '-'}`);
    });
}
