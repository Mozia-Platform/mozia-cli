import { readFileSync } from 'node:fs';
import { ApiError, apiRequest } from '../api.js';
import { loadConfig } from '../config.js';
import { registerSecret } from '../redact.js';
import { parseId, parseIdList } from '../validate.js';
import type { Command } from 'commander';

// Push management (Core 1.3.0). The CLI is a privileged, server-side admin tool: it reuses the
// existing login credential (Bearer token in ~/.mozia/config.json) that every other command
// uses, and Core authorizes these endpoints by the App `update` policy (providers) and the
// App `sendPush` policy / `push.send` capability (send). Nothing here ever accepts, prints, or
// logs raw credential material: provider secrets are read only from a file or standard input,
// never from a command-line argument, and Core never returns them.

// --- Shared response shapes -------------------------------------------------------------

/** Non-secret provider metadata, exactly what PushProviderConfigResource exposes. */
interface ProviderMetadata {
  id: number;
  provider: string;
  environment: string;
  enabled: boolean;
  version: number;
  configured: boolean;
  metadata?: Record<string, unknown>;
  validated_at?: string | null;
}

interface ProviderListResponse {
  success: boolean;
  data: ProviderMetadata[];
}

interface ProviderResponse {
  success: boolean;
  data: ProviderMetadata;
}

interface ValidateResponse {
  success: boolean;
  data: { validated: boolean; config: ProviderMetadata };
}

interface SendResponse {
  success: boolean;
  data: {
    notification_id: number | string;
    status: string;
    scheduled_at: string | null;
    deliveries: number;
  };
}

// --- Small local helpers ----------------------------------------------------------------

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
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/**
 * A notification id interpolated into a request path. It may be an integer or an opaque token
 * (ULID/UUID), so `parseId` is too strict — but it must never contain a character that could
 * retarget the request after URL normalisation. Anything outside [A-Za-z0-9_-] is refused.
 */
function parseNotificationId(raw: unknown): string {
  const id = typeof raw === 'string' ? raw.trim() : '';
  if (id === '' || !/^[A-Za-z0-9_-]+$/.test(id)) {
    fail(`--id must be a notification id (letters, digits, '-' or '_'); got ${JSON.stringify(raw)}.`);
  }
  return id;
}

/** One of 'sandbox' | 'production', or exit. */
function parseEnvironment(raw: unknown): string {
  if (raw === 'sandbox' || raw === 'production') return raw;
  fail(`--environment must be 'sandbox' or 'production' (got ${JSON.stringify(raw)}).`);
}

/** A boolean flag value ('true'|'false'), or exit. */
function parseBool(flag: string, raw: unknown): boolean {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  fail(`${flag} must be 'true' or 'false' (got ${JSON.stringify(raw)}).`);
}

/**
 * An absolute instant from a timezone-aware ISO-8601 string. A value without an explicit offset
 * (or trailing Z) is ambiguous — it would be read in the CLI host's local zone, not the
 * operator's intent — so it is refused rather than guessed. The returned value is UTC (…Z), the
 * one absolute instant Core should schedule.
 */
function parseScheduleAt(raw: string): string {
  const value = raw.trim();
  if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(value)) {
    fail(
      '--schedule-at must include a timezone: an offset like 2026-12-25T09:00:00+02:00 or a ' +
        'trailing Z for UTC. A time with no zone is ambiguous and is not sent.',
    );
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    fail(`--schedule-at is not a valid ISO-8601 instant (got ${JSON.stringify(raw)}).`);
  }
  return new Date(ms).toISOString();
}

/**
 * Read a secret (provider credentials) from a file or from standard input — never from a
 * command-line argument, so it cannot leak through the process table or shell history. Exactly
 * one source must be given.
 */
async function readSecretInput(
  what: string,
  fileFlag: string,
  stdinFlag: string,
  opts: { file?: string; stdin?: boolean },
): Promise<string> {
  const sources = [opts.file !== undefined, opts.stdin === true].filter(Boolean).length;
  if (sources === 0) {
    fail(
      `Provide ${what} with ${fileFlag} <path> or ${stdinFlag}. ` +
        'Credentials are never taken as a command-line argument.',
    );
  }
  if (sources > 1) {
    fail(`Choose one of ${fileFlag} and ${stdinFlag}.`);
  }

  if (opts.file !== undefined) {
    try {
      return readFileSync(opts.file, 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? 'error';
      // The path is operator-supplied and not secret; the file contents are never echoed.
      fail(`Cannot read ${opts.file} (${code}).`);
    }
  }

  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

// --- Provider configuration bodies ------------------------------------------------------

interface ConfigureOptions {
  app: string;
  environment?: string;
  enabled?: string;
  // FCM
  projectId?: string;
  credentialsFile?: string;
  credentialsStdin?: boolean;
  // APNs
  teamId?: string;
  keyId?: string;
  bundleId?: string;
  keyFile?: string;
  keyStdin?: boolean;
}

/** Common `environment`/`enabled` fields shared by configure and rotate. */
function applyCommonProviderFields(body: Record<string, unknown>, opts: ConfigureOptions): void {
  if (opts.environment !== undefined) body.environment = parseEnvironment(opts.environment);
  if (opts.enabled !== undefined) body.enabled = parseBool('--enabled', opts.enabled);
}

async function buildFcmBody(opts: ConfigureOptions): Promise<Record<string, unknown>> {
  const raw = await readSecretInput(
    'the FCM service-account credentials (JSON with client_email and private_key)',
    '--credentials-file',
    '--credentials-stdin',
    { file: opts.credentialsFile, stdin: opts.credentialsStdin },
  );

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    fail('The FCM credentials must be a JSON service-account file (with client_email and private_key).');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    fail('The FCM credentials JSON must be an object with client_email and private_key.');
  }

  const serviceAccount = parsed as Record<string, unknown>;
  const clientEmail = serviceAccount.client_email;
  const privateKey = serviceAccount.private_key;
  // Register before any validation so a later error message can never echo the key.
  if (typeof privateKey === 'string') registerSecret(privateKey);

  if (typeof clientEmail !== 'string' || clientEmail === '' || typeof privateKey !== 'string' || privateKey === '') {
    fail('The FCM credentials JSON must contain a non-empty client_email and private_key.');
  }

  const projectId = opts.projectId ?? (typeof serviceAccount.project_id === 'string' ? serviceAccount.project_id : undefined);
  if (!projectId) {
    fail('A project_id is required: pass --project-id, or include project_id in the credentials JSON.');
  }

  const body: Record<string, unknown> = {
    provider: 'fcm',
    metadata: { project_id: projectId },
    credentials: { client_email: clientEmail, private_key: privateKey },
  };
  applyCommonProviderFields(body, opts);
  return body;
}

async function buildApnsBody(opts: ConfigureOptions): Promise<Record<string, unknown>> {
  if (!opts.teamId || !opts.keyId || !opts.bundleId) {
    fail('APNs configuration requires --team-id, --key-id and --bundle-id.');
  }

  const p8 = await readSecretInput(
    'the APNs .p8 signing key',
    '--key-file',
    '--key-stdin',
    { file: opts.keyFile, stdin: opts.keyStdin },
  );
  registerSecret(p8.trim());
  if (p8.trim() === '') {
    fail('The APNs .p8 signing key is empty.');
  }

  const body: Record<string, unknown> = {
    provider: 'apns',
    metadata: { team_id: opts.teamId, key_id: opts.keyId, bundle_id: opts.bundleId },
    credentials: { p8_key: p8 },
  };
  applyCommonProviderFields(body, opts);
  return body;
}

/** POST a provider configuration (configure or rotate — the model versions each write). */
async function putProvider(
  appId: number,
  body: Record<string, unknown>,
  verb: 'Configured' | 'Rotated credentials for',
): Promise<void> {
  let response: ProviderResponse;
  try {
    response = await apiRequest<ProviderResponse>(`/apps/${appId}/push/providers`, { method: 'POST', body });
  } catch (error) {
    annotateProviderError(error, appId);
    throw error;
  }
  const config = response.data;
  console.log(`${verb} ${config.provider} on app ${appId} (config ${config.id}, version ${config.version}).`);
  printProviderMetadata(config);
}

/** A 403 on a provider write means the login lacks the App update permission. */
function annotateProviderError(error: unknown, appId: number): void {
  if (error instanceof ApiError && error.status === 403) {
    error.hint =
      `Managing push providers needs the update permission on app ${appId}. ` +
      'Ask an app owner or admin to grant it, or to make the change for you.';
  }
}

function printProviderMetadata(config: ProviderMetadata): void {
  // Credentials are never part of this object; printing it in full is safe.
  console.log(JSON.stringify(config, null, 2));
}

// --- Command registration ---------------------------------------------------------------

const UNAVAILABLE_NOTE =
  '\nRequires Mozia Core 1.3.0 push and a configured, enabled provider for the target. An app with no\n' +
  'provider answers 501 PUSH_UNAVAILABLE and nothing is sent; the command then exits 1.';

export function pushCommand(program: Command): void {
  const push = program
    .command('push')
    .description('Manage push providers, and send and track push notifications')
    .addHelpText('after', UNAVAILABLE_NOTE);

  registerProviders(push);
  registerSend(push);
  registerNotifications(push);
}

function registerProviders(push: Command): void {
  const providers = push.command('providers').description('Manage per-app push provider configuration (FCM, APNs)');

  providers
    .command('list')
    .description('List configured providers for an app (safe metadata only; never credentials)')
    .requiredOption('-a, --app <id>', 'App ID')
    .action(async (opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      const response = await apiRequest<ProviderListResponse>(`/apps/${appId}/push/providers`);
      if (!response.data?.length) {
        console.log('No push providers are configured for this app.');
        return;
      }
      console.table(
        response.data.map((config) => ({
          id: config.id,
          provider: cell(config.provider),
          environment: cell(config.environment),
          enabled: config.enabled === true,
          configured: config.configured === true,
          version: cell(config.version),
          validated_at: cell(config.validated_at),
        })),
      );
    });

  providers
    .command('inspect')
    .description('Show one provider configuration (safe metadata only; never credentials)')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('-i, --id <config>', 'Provider configuration ID')
    .action(async (opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      const configId = parseId('--id', opts.id);
      const response = await apiRequest<ProviderListResponse>(`/apps/${appId}/push/providers`);
      const config = response.data?.find((item) => item.id === configId);
      if (!config) {
        console.error(`No provider configuration ${configId} on app ${appId}.`);
        process.exit(1);
      }
      printProviderMetadata(config);
    });

  const configure = providers.command('configure').description('Configure a provider (credentials via file or STDIN only)');
  addFcmCommand(configure, 'Configured');
  addApnsCommand(configure, 'Configured');

  const rotate = providers
    .command('rotate')
    .description('Rotate a provider\'s credentials (re-sends new credentials; the server versions them)');
  addFcmCommand(rotate, 'Rotated credentials for');
  addApnsCommand(rotate, 'Rotated credentials for');

  providers
    .command('validate')
    .description('Validate a provider configuration against the provider')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('-i, --id <config>', 'Provider configuration ID')
    .action(async (opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      const configId = parseId('--id', opts.id);
      let response: ValidateResponse;
      try {
        response = await apiRequest<ValidateResponse>(`/apps/${appId}/push/providers/${configId}/validate`, {
          method: 'POST',
        });
      } catch (error) {
        annotateProviderError(error, appId);
        throw error;
      }
      console.log(response.data.validated ? 'Valid: the provider accepted the configuration.' : 'Invalid: the provider rejected the configuration.');
      printProviderMetadata(response.data.config);
      if (!response.data.validated) process.exit(1);
    });

  providers
    .command('enable')
    .description('Enable a provider configuration')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('-i, --id <config>', 'Provider configuration ID')
    .action((opts) => setProviderEnabled(opts, true));

  providers
    .command('disable')
    .description('Disable a provider configuration')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('-i, --id <config>', 'Provider configuration ID')
    .action((opts) => setProviderEnabled(opts, false));

  providers
    .command('remove')
    .description('Remove a provider configuration')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('-i, --id <config>', 'Provider configuration ID')
    .action(async (opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      const configId = parseId('--id', opts.id);
      try {
        await apiRequest<{ success: boolean; data: { deleted: boolean } }>(
          `/apps/${appId}/push/providers/${configId}`,
          { method: 'DELETE' },
        );
      } catch (error) {
        annotateProviderError(error, appId);
        throw error;
      }
      console.log(`Removed provider configuration ${configId} from app ${appId}.`);
    });
}

async function setProviderEnabled(opts: { app: string; id: string }, enabled: boolean): Promise<void> {
  ensureLoggedIn();
  const appId = parseId('--app', opts.app);
  const configId = parseId('--id', opts.id);
  let response: ProviderResponse;
  try {
    response = await apiRequest<ProviderResponse>(`/apps/${appId}/push/providers/${configId}`, {
      method: 'PUT',
      body: { enabled },
    });
  } catch (error) {
    annotateProviderError(error, appId);
    throw error;
  }
  console.log(`${enabled ? 'Enabled' : 'Disabled'} provider configuration ${configId} on app ${appId}.`);
  printProviderMetadata(response.data);
}

function addFcmCommand(parent: Command, verb: 'Configured' | 'Rotated credentials for'): void {
  parent
    .command('fcm')
    .description('FCM (Android). Credentials come from a Google service-account JSON file or STDIN')
    .requiredOption('-a, --app <id>', 'App ID')
    .option('--project-id <id>', 'FCM project id (or read from project_id in the credentials JSON)')
    .option('--environment <env>', 'sandbox or production')
    .option('--enabled <bool>', 'Set enabled to true or false on write')
    .option('--credentials-file <path>', 'Path to the service-account JSON (with client_email and private_key)')
    .option('--credentials-stdin', 'Read the service-account JSON from standard input')
    .action(async (opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      const body = await buildFcmBody(opts);
      await putProvider(appId, body, verb);
    });
}

function addApnsCommand(parent: Command, verb: 'Configured' | 'Rotated credentials for'): void {
  parent
    .command('apns')
    .description('APNs (iOS). The .p8 signing key comes from a file or STDIN')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('--team-id <id>', 'Apple team id')
    .requiredOption('--key-id <id>', 'APNs auth key id')
    .requiredOption('--bundle-id <id>', 'App bundle id')
    .option('--environment <env>', 'sandbox or production')
    .option('--enabled <bool>', 'Set enabled to true or false on write')
    .option('--key-file <path>', 'Path to the .p8 signing key')
    .option('--key-stdin', 'Read the .p8 signing key from standard input')
    .action(async (opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      const body = await buildApnsBody(opts);
      await putProvider(appId, body, verb);
    });
}

function registerSend(push: Command): void {
  push
    .command('send')
    .description('Send a push notification now, or schedule it with --schedule-at')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('-t, --title <title>', 'Notification title')
    .requiredOption('-b, --body <body>', 'Notification body')
    .option('-d, --data <json>', 'Custom data payload (JSON object)')
    .option('--installations <ids>', 'Target installation IDs (comma-separated)')
    .option('--app-users <ids>', 'Target app-user IDs (comma-separated)')
    .option('--users <ids>', 'Target app-user IDs (comma-separated; legacy alias of --app-users)')
    .option('--channels <names>', 'Target channel names (comma-separated)')
    .option('--broadcast', 'Send to every registered installation (must be explicit)')
    .option('--idempotency-key <key>', 'Idempotency key: a repeat with the same key is not re-sent')
    .option('--schedule-at <iso8601>', 'Schedule for a timezone-aware ISO-8601 instant (e.g. 2026-12-25T09:00:00+02:00)')
    .addHelpText('after', UNAVAILABLE_NOTE)
    .action(async (opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);

      const body: Record<string, unknown> = { title: opts.title, body: opts.body };

      if (opts.data !== undefined) {
        let data: unknown;
        try {
          data = JSON.parse(opts.data);
        } catch {
          fail('--data must be a JSON object, such as \'{"url":"https://example.com"}\'.');
        }
        if (data === null || typeof data !== 'object' || Array.isArray(data)) {
          fail('--data must be a JSON object, such as \'{"url":"https://example.com"}\'.');
        }
        body.data = data;
      }

      applyTargeting(body, opts);

      if (opts.idempotencyKey !== undefined) {
        if (opts.idempotencyKey === '') fail('--idempotency-key must not be empty.');
        body.idempotency_key = opts.idempotencyKey;
      }

      const scheduled = opts.scheduleAt !== undefined;
      if (scheduled) body.scheduled_at = parseScheduleAt(opts.scheduleAt);

      let response: SendResponse;
      try {
        response = await apiRequest<SendResponse>(`/apps/${appId}/push/send`, { method: 'POST', body });
      } catch (error) {
        if (error instanceof ApiError && error.status === 409 && error.code === 'PUSH_IDEMPOTENCY_CONFLICT') {
          error.hint = 'A notification with this idempotency key was already accepted; nothing new was sent.';
        }
        if (error instanceof ApiError && error.status === 403) {
          error.hint = `Sending push needs the push.send permission on app ${appId}.`;
        }
        throw error;
      }

      const { notification_id, status, scheduled_at, deliveries } = response.data;
      if (scheduled_at) {
        console.log(`Scheduled notification ${notification_id} for ${scheduled_at} (status: ${status}).`);
      } else {
        // provider_accepted and the queued states are not device delivery; report the status as-is.
        console.log(`Accepted notification ${notification_id} (status: ${status}, deliveries: ${deliveries}).`);
      }
      console.log(JSON.stringify(response.data, null, 2));
    });
}

/**
 * Resolve EXACTLY ONE targeting mode locally, mirroring Core (B2.1): a missing, empty,
 * combined or conflicting target is refused here, so the CLI never implicitly broadcasts and a
 * mistake never reaches the server as "everyone".
 */
function applyTargeting(body: Record<string, unknown>, opts: Record<string, string | boolean | undefined>): void {
  const broadcast = opts.broadcast === true;

  if (opts.appUsers !== undefined && opts.users !== undefined) {
    fail('Use --app-users or --users, not both (they target the same thing).');
  }

  const modes: string[] = [];
  if (opts.installations !== undefined) modes.push('--installations');
  if (opts.appUsers !== undefined || opts.users !== undefined) modes.push('--app-users');
  if (opts.channels !== undefined) modes.push('--channels');

  if (broadcast && modes.length > 0) {
    fail(`--broadcast cannot be combined with ${modes.join(', ')}.`);
  }
  if (!broadcast && modes.length === 0) {
    fail('A target is required: use one of --installations, --app-users, --channels, or --broadcast.');
  }
  if (modes.length > 1) {
    fail(`Choose exactly one targeting mode (got ${modes.join(', ')}).`);
  }

  if (broadcast) {
    body.broadcast = true;
    return;
  }
  if (opts.installations !== undefined) {
    body.installation_ids = parseIdList('--installations', String(opts.installations));
    return;
  }
  if (opts.appUsers !== undefined) {
    body.app_user_ids = parseIdList('--app-users', String(opts.appUsers));
    return;
  }
  if (opts.users !== undefined) {
    // Legacy field name, still accepted by Core as app-user targeting.
    body.user_ids = parseIdList('--users', String(opts.users));
    return;
  }
  body.channels = splitChannels(String(opts.channels));
}

function splitChannels(raw: string): string[] {
  const channels = raw.split(',').map((name) => name.trim()).filter((name) => name !== '');
  if (channels.length === 0) fail('--channels must list at least one channel name.');
  return channels;
}

function registerNotifications(push: Command): void {
  const notifications = push
    .command('notifications')
    .description('Inspect, cancel and retry sent or scheduled notifications');

  notifications
    .command('list')
    .description('List notification history for an app')
    .requiredOption('-a, --app <id>', 'App ID')
    .option('-l, --limit <n>', 'Limit', '20')
    .option('-s, --skip <n>', 'Skip', '0')
    .action(async (opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      const query = new URLSearchParams({ limit: String(opts.limit), skip: String(opts.skip) });
      const response = await apiRequest<{ success: boolean; data: Array<Record<string, unknown>>; meta?: { total?: number } | null }>(
        `/apps/${appId}/push/notifications?${query.toString()}`,
      );
      if (!response.data?.length) {
        console.log('No notifications found.');
        return;
      }
      console.table(
        response.data.map((item) => ({
          id: cell(item.id),
          status: cell(item.status),
          title: cell(item.title),
          scheduled_at: cell(item.scheduled_at),
          created_at: cell(item.created_at),
        })),
      );
      if (response.meta?.total !== undefined) console.log(`Total: ${response.meta.total}`);
    });

  notifications
    .command('get')
    .description('Show one notification, including its delivery status counts')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('-i, --id <id>', 'Notification ID')
    .action(async (opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      const id = parseNotificationId(opts.id);
      const response = await apiRequest<{ success: boolean; data: Record<string, unknown> }>(
        `/apps/${appId}/push/notifications/${id}`,
      );
      const data = response.data;
      // provider_accepted counts are provider acceptance, not confirmed device delivery.
      const counts = data?.delivery_status_counts;
      if (counts && typeof counts === 'object') {
        console.log('Delivery status counts:');
        for (const [state, n] of Object.entries(counts as Record<string, unknown>)) {
          console.log(`  ${state}: ${cell(n)}`);
        }
      }
      console.log(JSON.stringify(data, null, 2));
    });

  notifications
    .command('cancel')
    .description('Cancel a scheduled or in-flight notification (an already-sent one may not be cancellable)')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('-i, --id <id>', 'Notification ID')
    .action(async (opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      const id = parseNotificationId(opts.id);
      const response = await apiRequest<{ success: boolean; data?: Record<string, unknown> }>(
        `/apps/${appId}/push/notifications/${id}`,
        { method: 'DELETE' },
      );
      console.log(`Cancellation requested for notification ${id} on app ${appId}.`);
      if (response.data) console.log(JSON.stringify(response.data, null, 2));
    });

  notifications
    .command('retry')
    .description('Retry the eligible failed outcomes of a notification')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('-i, --id <id>', 'Notification ID')
    .action(async (opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      const id = parseNotificationId(opts.id);
      const response = await apiRequest<{ success: boolean; data?: Record<string, unknown> }>(
        `/apps/${appId}/push/notifications/${id}/retry`,
        { method: 'POST' },
      );
      console.log(`Retry requested for notification ${id} on app ${appId}.`);
      if (response.data) console.log(JSON.stringify(response.data, null, 2));
    });
}
