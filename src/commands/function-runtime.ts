import { ApiError, apiRequest } from '../api.js';
import { loadConfig } from '../config.js';
import { registerSecret } from '../redact.js';
import { pageQuery, parseId } from '../validate.js';
import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import type { Command } from 'commander';

// OSS Functions Runtime management + invocation (Mozia Core 1.6.0, unreleased, BETA). This is the
// privileged, server-side admin surface, mirroring the lifecycle-hook and webhook command groups:
// it reuses the existing login credential (Bearer token in ~/.mozia/config.json) that every other
// command uses — there is no second auth mechanism and no new HTTP client. Core gates these
// endpoints by the `functions.read` capability / `viewFunctions` ability (reads), the
// `functions.manage` capability / `manageFunctions` ability (writes), and the `functions.invoke`
// capability / `invokeFunctions` ability (invoke), with a per-function `invoke_auth` set on top.
//
// A function is addressed on the CLI by its NAME, but the control-plane routes bind the function
// model by its numeric id. Every per-function operation therefore resolves the name to an id with a
// single list lookup first (resolveFunctionId), then targets /apps/{app}/functions/{id}/...
//
// Functions execute OUT-OF-PROCESS in an isolated sandbox; this CLI never runs code. Secret values
// are write-only: a value passed to set-secret is registered for redaction before any request and is
// never echoed back — only the name and version are printed.

// --- The invoke_auth set (contract §5) -----------------------------------------------------

const INVOKE_AUTH = ['server', 'dashboard', 'app_user'] as const;

// --- Shared response shapes (controller safeMetadata / safeView) ---------------------------

/** A function's safe metadata — never source, env map or secrets. */
interface FunctionMeta {
  id: number;
  name: string;
  runtime: string;
  description: string | null;
  active: boolean;
  active_revision_id: number | null;
  timeout_ms: number;
  memory_mb: number;
  max_concurrency: number;
  invoke_auth: string[];
  allow_net: boolean;
  allow_env: string[];
  created_at: string | null;
  updated_at: string | null;
}

/** An immutable revision's safe metadata. */
interface Revision {
  id: number;
  revision: number;
  digest: string;
  entrypoint: string;
  size_bytes: number;
  created_at: string | null;
}

/** An invocation's safe view. result/logs/error_message are present only with the body (show/sync). */
interface Invocation {
  id: number;
  function_id: number;
  revision_id: number | null;
  correlation_id: string;
  mode: string;
  trigger: string;
  status: string;
  attempts: number;
  depth: number;
  duration_ms: number | null;
  exit_code: number | null;
  error_code: string | null;
  truncated: boolean;
  started_at: string | null;
  finished_at: string | null;
  created_at: string | null;
  result?: unknown;
  logs?: string | null;
  error_message?: string | null;
}

interface FunctionListResponse {
  success: boolean;
  data: FunctionMeta[];
  meta?: { limit: number; skip: number; total: number } | null;
}

interface FunctionResponse {
  success: boolean;
  data: FunctionMeta;
}

interface RevisionResponse {
  success: boolean;
  data: Revision;
}

interface RevisionListResponse {
  success: boolean;
  data: Revision[];
  meta?: { limit: number; skip: number; total: number } | null;
}

interface InvocationResponse {
  success: boolean;
  data: Invocation;
}

interface InvocationListResponse {
  success: boolean;
  data: Invocation[];
  meta?: { limit: number; skip: number; total: number } | null;
}

interface SecretResponse {
  success: boolean;
  data: { name: string; secret_version: number };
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

/** A 403 on a functions endpoint means the login lacks the required capability/ability. */
function annotateForbidden(error: unknown, appId: number, action: 'view' | 'manage' | 'invoke'): void {
  if (error instanceof ApiError && error.status === 403) {
    const need =
      action === 'view'
        ? 'the functions.read capability (viewFunctions)'
        : action === 'manage'
          ? 'the functions.manage capability (manageFunctions)'
          : 'the functions.invoke capability (invokeFunctions), and the function must opt the caller into its invoke_auth set';
    error.hint =
      `This needs ${need} on app ${appId}. ` +
      'Ask an app owner or admin to grant it, or to make the change for you.';
  }
}

/**
 * The runtime answers some domain failures with a nested `{error:{code,message}}` body (e.g.
 * FUNCTIONS_ISOLATION_UNAVAILABLE, FUNCTION_INACTIVE, FUNCTIONS_UNAVAILABLE), which the generic
 * handler cannot see. Surface that message as a hint so an operator gets the reason, not a bare
 * status line.
 */
function annotateFunctionError(error: unknown): void {
  if (!(error instanceof ApiError) || error.hint) return;
  const body = error.body as { error?: { code?: unknown; message?: unknown } } | undefined;
  const code = typeof body?.error?.code === 'string' ? body.error.code : undefined;
  const message = typeof body?.error?.message === 'string' ? body.error.message : undefined;
  if (message) {
    error.hint = code ? `${message} (${code})` : message;
  }
}

/** The invoke_auth set for create/update: each member must be a known principal kind. */
function parseInvokeAuth(raw: string): string[] {
  const parts = raw.split(',').map((p) => p.trim()).filter((p) => p !== '');
  if (parts.length === 0) fail('--invoke-auth must list at least one of: ' + INVOKE_AUTH.join(', ') + '.');
  const unknown = parts.filter((p) => !INVOKE_AUTH.includes(p as (typeof INVOKE_AUTH)[number]));
  if (unknown.length > 0) {
    fail(`Unknown --invoke-auth value(s): ${unknown.join(', ')}. Allowed: ${INVOKE_AUTH.join(', ')}.`);
  }
  // De-duplicate while preserving order.
  return [...new Set(parts)];
}

/** A comma-separated list of environment variable names (for --allow-env). */
function parseNameList(flag: string, raw: string): string[] {
  const parts = raw.split(',').map((p) => p.trim()).filter((p) => p !== '');
  if (parts.length === 0) fail(`${flag} must list at least one name.`);
  for (const name of parts) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      fail(`${flag}: "${name}" is not a valid environment variable name.`);
    }
  }
  return [...new Set(parts)];
}

/** Repeated `--env KEY=VAL` pairs into a map. The value may contain further '=' characters. */
function parseEnvPairs(raw: string[] | undefined): Record<string, string> | undefined {
  if (raw === undefined || raw.length === 0) return undefined;
  const env: Record<string, string> = {};
  for (const pair of raw) {
    const eq = pair.indexOf('=');
    if (eq <= 0) fail(`--env must be KEY=VALUE (got ${JSON.stringify(pair)}).`);
    const key = pair.slice(0, eq);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) fail(`--env: "${key}" is not a valid environment variable name.`);
    env[key] = pair.slice(eq + 1);
  }
  return env;
}

/**
 * Parse `--app-user-ids` into the per-function app-user access policy (M3). An empty value clears the
 * allow-list (any app user of the app may invoke, when `app_user` is in the invoke_auth set).
 */
function parseAppUserAccess(raw: string): { app_user_ids: number[] } | null {
  const parts = raw.split(',').map((p) => p.trim()).filter((p) => p.length > 0);
  if (parts.length === 0) return null;
  const ids = parts.map((p) => {
    if (!/^[1-9][0-9]*$/.test(p)) fail(`--app-user-ids: "${p}" is not a positive integer id.`);
    return Number(p);
  });
  return { app_user_ids: ids };
}

/** Parse `--service-grants` into a subset of records.read / records.write (service identity). */
function parseServiceGrants(raw: string): string[] {
  const allowed = ['records.read', 'records.write'];
  const parts = raw.split(',').map((p) => p.trim()).filter((p) => p.length > 0);
  const bad = parts.filter((p) => !allowed.includes(p));
  if (bad.length > 0) fail(`--service-grants: unknown value(s): ${bad.join(', ')}. Allowed: ${allowed.join(', ')}.`);
  return Array.from(new Set(parts));
}

/** The config body shared by create and update. `required` makes name mandatory (create). */
function buildConfigBody(opts: Record<string, unknown>): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (opts.description !== undefined) body.description = opts.description;
  if (opts.timeoutMs !== undefined) body.timeout_ms = parseCountOpt('--timeout-ms', opts.timeoutMs, 1);
  if (opts.memoryMb !== undefined) body.memory_mb = parseCountOpt('--memory-mb', opts.memoryMb, 1);
  if (opts.maxConcurrency !== undefined) body.max_concurrency = parseCountOpt('--max-concurrency', opts.maxConcurrency, 1);
  if (opts.invokeAuth !== undefined) body.invoke_auth = parseInvokeAuth(String(opts.invokeAuth));
  if (opts.appUserIds !== undefined) body.app_user_access = parseAppUserAccess(String(opts.appUserIds));
  if (opts.executionIdentity !== undefined) {
    const id = String(opts.executionIdentity);
    if (id !== 'caller' && id !== 'service') fail("--execution-identity must be 'caller' or 'service'.");
    body.execution_identity = id;
  }
  if (opts.serviceGrants !== undefined) body.service_grants = parseServiceGrants(String(opts.serviceGrants));
  if (opts.allowNet === true) body.allow_net = true;
  if (opts.allowEnv !== undefined) body.allow_env = parseNameList('--allow-env', String(opts.allowEnv));
  const env = parseEnvPairs(opts.env as string[] | undefined);
  if (env !== undefined) body.env = env;
  return body;
}

/** A positive-count option, reusing the canonical integer check. */
function parseCountOpt(flag: string, raw: unknown, min: number): number {
  const value = typeof raw === 'string' && /^(0|[1-9][0-9]*)$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(value) || value < min) {
    fail(`${flag} must be a whole number of at least ${min} (got ${JSON.stringify(raw)}).`);
  }
  return value;
}

function printFunction(fn: FunctionMeta): void {
  console.log(JSON.stringify(fn, null, 2));
}

/**
 * Resolve a function name to its numeric id within one app. The control plane binds the function
 * route by id, so the name the operator types is looked up once against the (name-unique-per-app)
 * list. A name that does not exist fails here, before the targeted request.
 */
async function resolveFunctionId(appId: number, name: string): Promise<number> {
  let response: FunctionListResponse;
  try {
    response = await apiRequest<FunctionListResponse>(`/apps/${appId}/functions?limit=200&skip=0`);
  } catch (error) {
    annotateForbidden(error, appId, 'view');
    throw error;
  }
  const match = (response.data ?? []).find((f) => f.name === name);
  if (!match) {
    fail(`No function named "${name}" on app ${appId}.`);
  }
  return match.id;
}

// --- Command registration -----------------------------------------------------------------

const AVAILABILITY_NOTE =
  '\nRequires Mozia Core 1.6.0 OSS Functions Runtime (BETA). Functions execute out-of-process in an\n' +
  'isolated sandbox; activation and invocation are fail-closed unless a policy-approved isolation\n' +
  'provider is available. Secret values are write-only and never echoed back.';

export function functionCommand(program: Command): void {
  const fn = program
    .command('function')
    .description('Manage OSS Functions Runtime functions, revisions, secrets and invocations')
    .addHelpText('after', AVAILABILITY_NOTE);

  registerManagement(fn);
  registerRevisions(fn);
  registerSecrets(fn);
  registerInvocation(fn);
}

function registerManagement(fn: Command): void {
  fn
    .command('list')
    .description('List functions for an app (never shows source or secrets)')
    .requiredOption('-a, --app <id>', 'App ID')
    .option('-l, --limit <n>', 'Limit', '25')
    .option('-s, --skip <n>', 'Skip', '0')
    .action(async (opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      const query = pageQuery(opts);

      let response: FunctionListResponse;
      try {
        response = await apiRequest<FunctionListResponse>(`/apps/${appId}/functions?${query.toString()}`);
      } catch (error) {
        annotateForbidden(error, appId, 'view');
        throw error;
      }

      if (!response.data?.length) {
        console.log('No functions found.');
        return;
      }

      console.table(
        response.data.map((f) => ({
          id: f.id,
          name: cell(f.name),
          runtime: cell(f.runtime),
          active: f.active === true,
          active_revision_id: cell(f.active_revision_id),
          invoke_auth: cell(f.invoke_auth),
          allow_net: f.allow_net === true,
          created_at: cell(f.created_at),
        })),
      );
      if (response.meta) console.log(`Total: ${response.meta.total ?? '-'}`);
    });

  fn
    .command('show <name>')
    .description('Show one function (metadata + active revision pointer; no source, no secrets)')
    .requiredOption('-a, --app <id>', 'App ID')
    .action(async (name, opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      const id = await resolveFunctionId(appId, name);
      let response: FunctionResponse;
      try {
        response = await apiRequest<FunctionResponse>(`/apps/${appId}/functions/${id}`);
      } catch (error) {
        annotateForbidden(error, appId, 'view');
        throw error;
      }
      printFunction(response.data);
    });

  fn
    .command('create <name>')
    .description('Create a function (activation is gated by a policy-approved isolation provider)')
    .requiredOption('-a, --app <id>', 'App ID')
    .option('-d, --description <text>', 'Human description')
    .option('--timeout-ms <ms>', 'Per-invocation wall-clock timeout in milliseconds')
    .option('--memory-mb <mb>', 'Memory limit in megabytes')
    .option('--max-concurrency <n>', 'Maximum concurrent invocations')
    .option('--invoke-auth <list>', `Who may invoke, comma-separated (${INVOKE_AUTH.join(', ')})`)
    .option('--app-user-ids <list>', 'Restrict app_user invocation to these app-user ids (comma-separated; empty = any app user of the app)')
    .option('--execution-identity <id>', 'Core-broker identity: caller (default) or service')
    .option('--service-grants <list>', 'For --execution-identity service: records.read,records.write (comma-separated)')
    .option('--allow-net', 'Allow the function scoped Core record access via the in-process broker (no raw internet egress in 1.6.0)')
    .option('--allow-env <list>', 'Declared environment variable names, comma-separated')
    .option('--env <pair...>', 'Non-secret env entries as KEY=VALUE (repeatable)')
    .action(async (name, opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);

      const body: Record<string, unknown> = { name, ...buildConfigBody(opts) };

      let response: FunctionResponse;
      try {
        response = await apiRequest<FunctionResponse>(`/apps/${appId}/functions`, { method: 'POST', body });
      } catch (error) {
        annotateForbidden(error, appId, 'manage');
        annotateFunctionError(error);
        throw error;
      }
      console.log(`Created function "${name}" (id ${response.data.id}) on app ${appId}.`);
      printFunction(response.data);
      console.log('Deploy a revision next: mozia function deploy ' + name + ' --file <path.js>, then activate it.');
    });

  fn
    .command('update <name>')
    .description('Update a function\'s configuration (partial; name and runtime are fixed)')
    .requiredOption('-a, --app <id>', 'App ID')
    .option('-d, --description <text>', 'Human description')
    .option('--timeout-ms <ms>', 'Per-invocation wall-clock timeout in milliseconds')
    .option('--memory-mb <mb>', 'Memory limit in megabytes')
    .option('--max-concurrency <n>', 'Maximum concurrent invocations')
    .option('--invoke-auth <list>', `Who may invoke, comma-separated (${INVOKE_AUTH.join(', ')})`)
    .option('--app-user-ids <list>', 'Restrict app_user invocation to these app-user ids (comma-separated; empty = any app user of the app)')
    .option('--execution-identity <id>', 'Core-broker identity: caller (default) or service')
    .option('--service-grants <list>', 'For --execution-identity service: records.read,records.write (comma-separated)')
    .option('--allow-net', 'Allow the function scoped Core record access via the in-process broker (no raw internet egress in 1.6.0)')
    .option('--allow-env <list>', 'Declared environment variable names, comma-separated (replaces)')
    .option('--env <pair...>', 'Non-secret env entries as KEY=VALUE (repeatable; replaces the map)')
    .action(async (name, opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);

      const body = buildConfigBody(opts);
      if (Object.keys(body).length === 0) {
        fail(
          'Nothing to update. Pass at least one of --description, --timeout-ms, --memory-mb, ' +
            '--max-concurrency, --invoke-auth, --allow-net, --allow-env or --env.',
        );
      }

      const id = await resolveFunctionId(appId, name);
      let response: FunctionResponse;
      try {
        response = await apiRequest<FunctionResponse>(`/apps/${appId}/functions/${id}`, { method: 'PATCH', body });
      } catch (error) {
        annotateForbidden(error, appId, 'manage');
        annotateFunctionError(error);
        throw error;
      }
      console.log(`Updated function "${name}" (id ${id}) on app ${appId}.`);
      printFunction(response.data);
    });

  fn
    .command('delete <name>')
    .description('Delete a function (soft delete; stops invocation, keeps history)')
    .requiredOption('-a, --app <id>', 'App ID')
    .option('-y, --yes', 'Skip the confirmation prompt')
    .action(async (name, opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);

      if (!opts.yes) {
        // Deleting a function stops its invocations and cannot be undone from the CLI, so a person
        // confirms it. Without a terminal nobody can: refuse rather than take an answer from a pipe
        // or be killed mid-prompt. A script passes --yes deliberately.
        if (!process.stdin.isTTY) {
          console.error('Deleting a function needs confirmation, and there is no terminal to ask on.');
          console.error('Nothing was changed. To delete from a script, pass --yes deliberately.');
          process.exit(1);
        }
        const { default: inquirer } = await import('inquirer');
        const { confirmed } = await inquirer.prompt<{ confirmed: boolean }>([
          {
            type: 'confirm',
            name: 'confirmed',
            message: `Delete function "${name}" on app ${appId}? It stops invoking and this cannot be undone here.`,
            default: false,
          },
        ]);
        if (!confirmed) {
          console.log('Aborted. Nothing was changed.');
          return;
        }
      }

      const id = await resolveFunctionId(appId, name);
      let response: { success: boolean; message?: string };
      try {
        response = await apiRequest<{ success: boolean; message?: string }>(`/apps/${appId}/functions/${id}`, { method: 'DELETE' });
      } catch (error) {
        annotateForbidden(error, appId, 'manage');
        throw error;
      }
      console.log(response.message ?? `Deleted function "${name}" from app ${appId}.`);
    });

  fn
    .command('activate <name>')
    .description('Activate a function, optionally pinning a revision (gated by the isolation provider)')
    .requiredOption('-a, --app <id>', 'App ID')
    .option('--revision <id>', 'Revision id to activate (default: the function\'s current active revision)')
    .action(async (name, opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      const body: Record<string, unknown> = {};
      if (opts.revision !== undefined) body.revision_id = parseId('--revision', opts.revision);

      const id = await resolveFunctionId(appId, name);
      let response: FunctionResponse;
      try {
        response = await apiRequest<FunctionResponse>(`/apps/${appId}/functions/${id}/activate`, { method: 'POST', body });
      } catch (error) {
        annotateForbidden(error, appId, 'manage');
        annotateFunctionError(error);
        throw error;
      }
      console.log(`Activated function "${name}" (id ${id}) on app ${appId}.`);
      printFunction(response.data);
    });

  fn
    .command('deactivate <name>')
    .description('Deactivate a function (stops invocation; the revision is retained)')
    .requiredOption('-a, --app <id>', 'App ID')
    .action(async (name, opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      const id = await resolveFunctionId(appId, name);
      let response: FunctionResponse;
      try {
        response = await apiRequest<FunctionResponse>(`/apps/${appId}/functions/${id}/deactivate`, { method: 'POST' });
      } catch (error) {
        annotateForbidden(error, appId, 'manage');
        throw error;
      }
      console.log(`Deactivated function "${name}" (id ${id}) on app ${appId}.`);
      printFunction(response.data);
    });
}

function registerRevisions(fn: Command): void {
  fn
    .command('deploy <name>')
    .description('Deploy a new immutable revision from a local JS file (returns its number + digest)')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('-f, --file <path>', 'Path to the JavaScript entry module to deploy')
    .option('--entrypoint <file>', 'Entry module name recorded for the revision', 'main.js')
    .action(async (name, opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);

      let source: string;
      try {
        source = readFileSync(resolvePath(process.cwd(), opts.file), 'utf8');
      } catch (error) {
        fail(`Cannot read --file ${opts.file}: ${(error as NodeJS.ErrnoException).code ?? 'error'}.`);
      }
      if (source.trim() === '') fail(`--file ${opts.file} is empty; nothing to deploy.`);

      const body: Record<string, unknown> = { source, entrypoint: opts.entrypoint };

      const id = await resolveFunctionId(appId, name);
      let response: RevisionResponse;
      try {
        response = await apiRequest<RevisionResponse>(`/apps/${appId}/functions/${id}/revisions`, { method: 'POST', body });
      } catch (error) {
        annotateForbidden(error, appId, 'manage');
        annotateFunctionError(error);
        throw error;
      }
      const revision = response.data;
      console.log(`Deployed revision ${revision.revision} of function "${name}" on app ${appId}.`);
      console.log(`Digest: ${revision.digest}`);
      console.log(`Revision id ${revision.id}, entrypoint ${revision.entrypoint}, ${revision.size_bytes} bytes.`);
      console.log(`Activate it with: mozia function activate ${name} -a ${appId} --revision ${revision.id}`);
    });

  fn
    .command('revisions <name>')
    .description('List a function\'s revisions (newest first; source is never returned)')
    .requiredOption('-a, --app <id>', 'App ID')
    .option('-l, --limit <n>', 'Limit', '25')
    .option('-s, --skip <n>', 'Skip', '0')
    .action(async (name, opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      const query = pageQuery(opts);
      const id = await resolveFunctionId(appId, name);

      let response: RevisionListResponse;
      try {
        response = await apiRequest<RevisionListResponse>(`/apps/${appId}/functions/${id}/revisions?${query.toString()}`);
      } catch (error) {
        annotateForbidden(error, appId, 'view');
        throw error;
      }

      if (!response.data?.length) {
        console.log('No revisions found.');
        return;
      }

      console.table(
        response.data.map((r) => ({
          id: r.id,
          revision: r.revision,
          digest: cell(r.digest),
          entrypoint: cell(r.entrypoint),
          size_bytes: cell(r.size_bytes),
          created_at: cell(r.created_at),
        })),
      );
      if (response.meta) console.log(`Total: ${response.meta.total ?? '-'}`);
    });
}

function registerSecrets(fn: Command): void {
  fn
    .command('set-secret <name> <secretName>')
    .description('Set (or replace) a write-only secret; the value is never echoed back')
    .requiredOption('-a, --app <id>', 'App ID')
    .option('--value <value>', 'Secret value (omit to read it from stdin or a hidden prompt)')
    .action(async (name, secretName, opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(secretName)) {
        fail(`"${secretName}" is not a valid secret name (environment variable name).`);
      }

      const value = await readSecretValue(opts.value);
      if (value === '') fail('The secret value must not be empty.');
      // Register before any request so a server error that echoes the body cannot reprint it.
      registerSecret(value);

      const id = await resolveFunctionId(appId, name);
      let response: SecretResponse;
      try {
        response = await apiRequest<SecretResponse>(
          `/apps/${appId}/functions/${id}/secrets/${encodeURIComponent(secretName)}`,
          { method: 'PUT', body: { value } },
        );
      } catch (error) {
        annotateForbidden(error, appId, 'manage');
        annotateFunctionError(error);
        throw error;
      }
      // Never print the value — only the name and the new version.
      console.log(`Set secret "${response.data.name}" on function "${name}" (app ${appId}), version ${response.data.secret_version}.`);
      console.log('The value is write-only: it is never returned, logged or echoed. Store it elsewhere if you need it again.');
    });

  fn
    .command('delete-secret <name> <secretName>')
    .description('Delete a function secret')
    .requiredOption('-a, --app <id>', 'App ID')
    .action(async (name, secretName, opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      const id = await resolveFunctionId(appId, name);
      let response: { success: boolean; message?: string };
      try {
        response = await apiRequest<{ success: boolean; message?: string }>(
          `/apps/${appId}/functions/${id}/secrets/${encodeURIComponent(secretName)}`,
          { method: 'DELETE' },
        );
      } catch (error) {
        annotateForbidden(error, appId, 'manage');
        throw error;
      }
      console.log(response.message ?? `Deleted secret "${secretName}" from function "${name}" (app ${appId}).`);
    });
}

/**
 * The secret value: a `--value` flag wins; otherwise read it from a non-TTY stdin (a pipe) or ask
 * for it on a hidden prompt. It is never echoed and is registered for redaction by the caller.
 */
async function readSecretValue(flagValue: unknown): Promise<string> {
  if (typeof flagValue === 'string') return flagValue;

  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    // A trailing newline from `echo` is not part of the secret.
    return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
  }

  const { default: inquirer } = await import('inquirer');
  const { value } = await inquirer.prompt<{ value: string }>([
    { type: 'password', name: 'value', mask: '*', message: 'Secret value:' },
  ]);
  return value;
}

function registerInvocation(fn: Command): void {
  fn
    .command('invoke <name>')
    .description('Invoke a function, synchronously (default) or asynchronously')
    .requiredOption('-a, --app <id>', 'App ID')
    .option('--input <json>', 'Invocation input as a JSON string')
    .option('--input-file <path>', 'Read the JSON invocation input from a file')
    .option('--sync', 'Run synchronously and wait for the result (default)')
    .option('--async', 'Enqueue and return the invocation id without waiting')
    .action(async (name, opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);

      if (opts.sync && opts.async) fail('Choose one of --sync or --async.');
      if (opts.input !== undefined && opts.inputFile !== undefined) {
        fail('Choose one of --input or --input-file.');
      }
      const mode = opts.async ? 'async' : 'sync';

      const body: Record<string, unknown> = { mode };
      const input = resolveInput(opts);
      if (input !== undefined) body.input = input;

      const id = await resolveFunctionId(appId, name);
      let response: InvocationResponse;
      try {
        response = await apiRequest<InvocationResponse>(`/apps/${appId}/functions/${id}/invoke`, { method: 'POST', body });
      } catch (error) {
        annotateForbidden(error, appId, 'invoke');
        annotateFunctionError(error);
        throw error;
      }

      const invocation = response.data;
      if (mode === 'async') {
        console.log(`Queued invocation ${invocation.id} for function "${name}" on app ${appId} (status: ${invocation.status}).`);
        console.log(`Follow it with: mozia function invocation ${name} ${invocation.id} -a ${appId}`);
        return;
      }
      console.log(`Invoked function "${name}" on app ${appId} — status: ${invocation.status}.`);
      console.log(JSON.stringify(invocation, null, 2));
    });

  fn
    .command('invocations <name>')
    .description('List a function\'s invocation history (newest first)')
    .requiredOption('-a, --app <id>', 'App ID')
    .option('-l, --limit <n>', 'Limit', '25')
    .option('-s, --skip <n>', 'Skip', '0')
    .action(async (name, opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      const query = pageQuery(opts);
      const id = await resolveFunctionId(appId, name);

      let response: InvocationListResponse;
      try {
        response = await apiRequest<InvocationListResponse>(`/apps/${appId}/functions/${id}/invocations?${query.toString()}`);
      } catch (error) {
        annotateForbidden(error, appId, 'view');
        throw error;
      }

      if (!response.data?.length) {
        console.log('No invocations found.');
        return;
      }

      console.table(
        response.data.map((i) => ({
          id: i.id,
          mode: cell(i.mode),
          trigger: cell(i.trigger),
          status: cell(i.status),
          attempts: cell(i.attempts),
          duration_ms: cell(i.duration_ms),
          error_code: cell(i.error_code),
          created_at: cell(i.created_at),
        })),
      );
      if (response.meta) console.log(`Total: ${response.meta.total ?? '-'}`);
    });

  fn
    .command('invocation <name> <id>')
    .description('Show one invocation: status, logs, result and error')
    .requiredOption('-a, --app <id>', 'App ID')
    .action(async (name, invocationId, opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      const invId = parseId('<id>', invocationId);
      const id = await resolveFunctionId(appId, name);

      let response: InvocationResponse;
      try {
        response = await apiRequest<InvocationResponse>(`/apps/${appId}/functions/${id}/invocations/${invId}`);
      } catch (error) {
        annotateForbidden(error, appId, 'view');
        throw error;
      }
      console.log(JSON.stringify(response.data, null, 2));
    });
}

/** The invocation input: a JSON string from --input, or JSON read from --input-file. */
function resolveInput(opts: { input?: unknown; inputFile?: unknown }): unknown {
  let raw: string | undefined;
  if (typeof opts.input === 'string') {
    raw = opts.input;
  } else if (typeof opts.inputFile === 'string') {
    try {
      raw = readFileSync(resolvePath(process.cwd(), opts.inputFile), 'utf8');
    } catch (error) {
      fail(`Cannot read --input-file ${opts.inputFile}: ${(error as NodeJS.ErrnoException).code ?? 'error'}.`);
    }
  }
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    fail('The invocation input must be valid JSON.');
  }
}
