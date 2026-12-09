import { ApiError, apiRequest } from '../api.js';
import { loadConfig } from '../config.js';
import { registerSecret } from '../redact.js';
import { pageQuery, parseId } from '../validate.js';
import type { Command } from 'commander';

// Webhook management (Core 1.4.0, unreleased). This is the privileged, server-side admin
// surface: it reuses the existing login credential (Bearer token in ~/.mozia/config.json) that
// every other command uses — there is no second auth mechanism. Core gates these endpoints by
// the `webhooks.read` capability / `viewWebhooks` ability (reads) and the `webhooks.manage`
// capability / `manageWebhooks` ability (writes). The signing secret is server-generated and
// revealed exactly once, at create and rotate-secret; it is never present in list/inspect
// output, never stored in CLI config, and never echoed in an error (registerSecret removes it
// from any diagnostic that might repeat it).

// --- Supported event types (contract §6 — the only emitted events in 1.4.0) ---------------

const SUPPORTED_EVENTS = ['record.created', 'record.updated', 'record.deleted'] as const;

// --- Shared response shapes (contract §5) -------------------------------------------------

/** `safeMetadata()` — the subscription object. The signing secret is never present ($hidden). */
interface Subscription {
  id: number;
  name: string | null;
  url: string;
  events: string[];
  collection_id: number | null;
  enabled: boolean;
  secret_version: number;
  created_at: string | null;
  updated_at: string | null;
}

/** `safeFields()` — the delivery object. */
interface Delivery {
  id: number;
  event_id: string;
  subscription_id: number;
  status: string;
  attempts: number;
  last_status_code: number | null;
  last_error_code: string | null;
  response_summary: string | null;
  next_attempt_at: string | null;
  last_attempt_at: string | null;
  delivered_at: string | null;
  created_at: string | null;
}

interface SubscriptionListResponse {
  success: boolean;
  data: Subscription[];
  meta?: { limit: number; skip: number; total: number } | null;
}

interface SubscriptionResponse {
  success: boolean;
  data: Subscription;
}

interface CreateResponse {
  success: boolean;
  data: { subscription: Subscription; signing_secret: string };
}

interface RotateResponse {
  success: boolean;
  data: { signing_secret: string; secret_version: number };
}

interface DeliveryListResponse {
  success: boolean;
  data: Delivery[];
  meta?: { limit: number; skip: number; total: number } | null;
}

interface DeliveryResponse {
  success: boolean;
  data: Delivery;
}

interface TestResponse {
  success: boolean;
  data: { delivery: Delivery };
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
 * The event types for a create/update. Each must be one Core actually emits; an unknown value
 * is refused here rather than sent, so a typo like `record.create` fails with the supported
 * list instead of a bare 422. `required` is set for create (where `events` is mandatory).
 */
function parseEvents(raw: string[] | undefined, required: boolean): string[] | undefined {
  if (raw === undefined || raw.length === 0) {
    if (required) {
      fail(`At least one --event is required. Supported events: ${SUPPORTED_EVENTS.join(', ')}.`);
    }
    return undefined;
  }
  const unknown = raw.filter((event) => !SUPPORTED_EVENTS.includes(event as (typeof SUPPORTED_EVENTS)[number]));
  if (unknown.length > 0) {
    fail(`Unsupported event type(s): ${unknown.join(', ')}. Supported events: ${SUPPORTED_EVENTS.join(', ')}.`);
  }
  return raw;
}

/**
 * A webhook delivery URL. Core requires HTTPS and ≤2048 characters and applies its own SSRF
 * destination policy (a blocked host answers 422); the scheme and length are checked here so an
 * obvious mistake fails before a request, matching the contract's §4 rules.
 */
function parseWebhookUrl(raw: string): string {
  const url = raw.trim();
  if (url === '') fail('--url must not be empty.');
  if (url.length > 2048) fail('--url must be at most 2048 characters.');
  if (!url.startsWith('https://')) {
    fail('--url must start with https:// — Core delivers webhooks over HTTPS only.');
  }
  return url;
}

/** One of 'true' | 'false', or exit. */
function parseBool(flag: string, raw: unknown): boolean {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  fail(`${flag} must be 'true' or 'false' (got ${JSON.stringify(raw)}).`);
}

/** A 403 on a webhook endpoint means the login lacks the required capability/ability. */
function annotateForbidden(error: unknown, appId: number, action: 'view' | 'manage'): void {
  if (error instanceof ApiError && error.status === 403) {
    const need = action === 'view' ? 'the webhooks.read capability (viewWebhooks)' : 'the webhooks.manage capability (manageWebhooks)';
    error.hint =
      `This needs ${need} on app ${appId}. ` +
      'Ask an app owner or admin to grant it, or to make the change for you.';
  }
}

function printSubscription(subscription: Subscription): void {
  // The signing secret is never part of this object; printing it in full is safe.
  console.log(JSON.stringify(subscription, null, 2));
}

function printDelivery(delivery: Delivery): void {
  console.log(JSON.stringify(delivery, null, 2));
}

// --- Command registration -----------------------------------------------------------------

const AVAILABILITY_NOTE =
  '\nRequires Mozia Core 1.4.0 webhooks. The signing secret is shown once, at create and\n' +
  `rotate-secret, and never again. Supported events: ${SUPPORTED_EVENTS.join(', ')}.`;

export function webhooksCommand(program: Command): void {
  const webhook = program
    .command('webhook')
    .description('Manage webhook subscriptions and inspect their deliveries')
    .addHelpText('after', AVAILABILITY_NOTE);

  registerSubscriptions(webhook);
  registerDeliveries(webhook);
}

function registerSubscriptions(webhook: Command): void {
  webhook
    .command('list')
    .description('List webhook subscriptions for an app (never shows the signing secret)')
    .requiredOption('-a, --app <id>', 'App ID')
    .option('-l, --limit <n>', 'Limit', '25')
    .option('-s, --skip <n>', 'Skip', '0')
    .action(async (opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      const query = pageQuery(opts);

      let response: SubscriptionListResponse;
      try {
        response = await apiRequest<SubscriptionListResponse>(`/apps/${appId}/webhooks?${query.toString()}`);
      } catch (error) {
        annotateForbidden(error, appId, 'view');
        throw error;
      }

      if (!response.data?.length) {
        console.log('No webhook subscriptions found.');
        return;
      }

      console.table(
        response.data.map((subscription) => ({
          id: subscription.id,
          name: cell(subscription.name),
          url: cell(subscription.url),
          events: cell(subscription.events),
          collection_id: cell(subscription.collection_id),
          enabled: subscription.enabled === true,
          secret_version: cell(subscription.secret_version),
          created_at: cell(subscription.created_at),
        })),
      );
      console.log(`Total: ${response.meta?.total ?? '-'}`);
    });

  webhook
    .command('inspect')
    .description('Show one webhook subscription (never shows the signing secret)')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('-i, --id <id>', 'Webhook subscription ID')
    .action(async (opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      const webhookId = parseId('--id', opts.id);
      let response: SubscriptionResponse;
      try {
        response = await apiRequest<SubscriptionResponse>(`/apps/${appId}/webhooks/${webhookId}`);
      } catch (error) {
        annotateForbidden(error, appId, 'view');
        throw error;
      }
      printSubscription(response.data);
    });

  webhook
    .command('create')
    .description('Create a webhook subscription (its signing secret is shown once)')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('-u, --url <url>', 'Delivery URL (https:// only)')
    .requiredOption('-e, --event <type...>', `Event type(s) to subscribe to (${SUPPORTED_EVENTS.join(', ')})`)
    .option('-n, --name <name>', 'Subscription name')
    .option('-c, --collection <id>', 'Scope deliveries to one collection in this app')
    .action(async (opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      const url = parseWebhookUrl(opts.url);
      const events = parseEvents(opts.event, true);

      const body: Record<string, unknown> = { url, events };
      if (opts.name !== undefined) body.name = opts.name;
      if (opts.collection !== undefined) body.collection_id = parseId('--collection', opts.collection);

      let response: CreateResponse;
      try {
        response = await apiRequest<CreateResponse>(`/apps/${appId}/webhooks`, { method: 'POST', body });
      } catch (error) {
        annotateForbidden(error, appId, 'manage');
        throw error;
      }

      const { subscription, signing_secret } = response.data;
      // Register the secret before printing anything else, so it can never reach a later error
      // diagnostic. It is still printed once, on purpose, on the dedicated line below.
      registerSecret(signing_secret);

      console.log(`Created webhook subscription ${subscription.id} on app ${appId}.`);
      printSubscription(subscription);
      console.log(`Signing secret: ${signing_secret}`);
      console.log('This is the only time the signing secret is shown. Store it now; it cannot be retrieved later.');
      console.log('Your receiver verifies the Mozia-Webhook-Signature header with it (HMAC-SHA256 over "{timestamp}.{rawBody}").');
    });

  webhook
    .command('update')
    .description('Update a webhook subscription (partial; the signing secret is never changed here)')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('-i, --id <id>', 'Webhook subscription ID')
    .option('-u, --url <url>', 'New delivery URL (https:// only; keeps the same secret)')
    .option('-e, --event <type...>', `Replace the subscribed event type(s) (${SUPPORTED_EVENTS.join(', ')})`)
    .option('-n, --name <name>', 'New subscription name')
    .option('-c, --collection <id>', 'Scope deliveries to one collection in this app')
    .option('--clear-collection', 'Remove the collection scope (deliver for the whole app)')
    .option('--enabled <bool>', 'Enable or disable the subscription (true or false)')
    .action(async (opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      const webhookId = parseId('--id', opts.id);

      if (opts.collection !== undefined && opts.clearCollection) {
        fail('Choose one of --collection or --clear-collection.');
      }

      const body: Record<string, unknown> = {};
      if (opts.url !== undefined) body.url = parseWebhookUrl(opts.url);
      const events = parseEvents(opts.event, false);
      if (events !== undefined) body.events = events;
      if (opts.name !== undefined) body.name = opts.name;
      if (opts.collection !== undefined) body.collection_id = parseId('--collection', opts.collection);
      if (opts.clearCollection) body.collection_id = null;
      if (opts.enabled !== undefined) body.enabled = parseBool('--enabled', opts.enabled);

      if (Object.keys(body).length === 0) {
        fail('Nothing to update. Pass at least one of --url, --event, --name, --collection, --clear-collection or --enabled.');
      }

      let response: SubscriptionResponse;
      try {
        response = await apiRequest<SubscriptionResponse>(`/apps/${appId}/webhooks/${webhookId}`, { method: 'PATCH', body });
      } catch (error) {
        annotateForbidden(error, appId, 'manage');
        throw error;
      }
      console.log(`Updated webhook subscription ${webhookId} on app ${appId}.`);
      printSubscription(response.data);
    });

  webhook
    .command('enable')
    .description('Enable a webhook subscription')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('-i, --id <id>', 'Webhook subscription ID')
    .action((opts) => setEnabled(opts, true));

  webhook
    .command('disable')
    .description('Disable a webhook subscription')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('-i, --id <id>', 'Webhook subscription ID')
    .action((opts) => setEnabled(opts, false));

  webhook
    .command('rotate-secret')
    .description('Rotate a subscription\'s signing secret (the new secret is shown once)')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('-i, --id <id>', 'Webhook subscription ID')
    .action(async (opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      const webhookId = parseId('--id', opts.id);

      let response: RotateResponse;
      try {
        response = await apiRequest<RotateResponse>(`/apps/${appId}/webhooks/${webhookId}/rotate-secret`, { method: 'POST' });
      } catch (error) {
        annotateForbidden(error, appId, 'manage');
        throw error;
      }

      const { signing_secret, secret_version } = response.data;
      registerSecret(signing_secret);
      console.log(`Rotated the signing secret for webhook ${webhookId} on app ${appId} (secret version ${secret_version}).`);
      console.log(`Signing secret: ${signing_secret}`);
      console.log('This is the only time the new signing secret is shown. Update your receiver to it now; new deliveries are signed with it.');
    });

  webhook
    .command('remove')
    .description('Delete a webhook subscription (soft delete; stops further deliveries)')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('-i, --id <id>', 'Webhook subscription ID')
    .option('-y, --yes', 'Skip the confirmation prompt')
    .action(async (opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      const webhookId = parseId('--id', opts.id);

      if (!opts.yes) {
        // Deleting a subscription stops its deliveries and cannot be undone from the CLI, so a
        // person confirms it. Without a terminal nobody can: refuse rather than take an answer
        // from a pipe or be killed mid-prompt. A script passes --yes deliberately.
        if (!process.stdin.isTTY) {
          console.error('Deleting a webhook subscription needs confirmation, and there is no terminal to ask on.');
          console.error('Nothing was changed. To delete from a script, pass --yes deliberately.');
          process.exit(1);
        }
        const { default: inquirer } = await import('inquirer');
        const { confirmed } = await inquirer.prompt<{ confirmed: boolean }>([
          {
            type: 'confirm',
            name: 'confirmed',
            message: `Delete webhook subscription ${webhookId} on app ${appId}? Deliveries stop and this cannot be undone here.`,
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
        response = await apiRequest<{ success: boolean; message?: string }>(`/apps/${appId}/webhooks/${webhookId}`, { method: 'DELETE' });
      } catch (error) {
        annotateForbidden(error, appId, 'manage');
        throw error;
      }
      console.log(response.message ?? `Deleted webhook subscription ${webhookId} from app ${appId}.`);
    });
}

async function setEnabled(opts: { app: string; id: string }, enabled: boolean): Promise<void> {
  ensureLoggedIn();
  const appId = parseId('--app', opts.app);
  const webhookId = parseId('--id', opts.id);
  const segment = enabled ? 'enable' : 'disable';
  let response: SubscriptionResponse;
  try {
    response = await apiRequest<SubscriptionResponse>(`/apps/${appId}/webhooks/${webhookId}/${segment}`, { method: 'POST' });
  } catch (error) {
    annotateForbidden(error, appId, 'manage');
    throw error;
  }
  console.log(`${enabled ? 'Enabled' : 'Disabled'} webhook subscription ${webhookId} on app ${appId}.`);
  printSubscription(response.data);
}

function registerDeliveries(webhook: Command): void {
  const deliveries = webhook
    .command('deliveries')
    .description('Inspect and retry a subscription\'s delivery attempts');

  deliveries
    .command('list')
    .description('List delivery attempts for a webhook subscription')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('-i, --id <id>', 'Webhook subscription ID')
    .option('-l, --limit <n>', 'Limit', '25')
    .option('-s, --skip <n>', 'Skip', '0')
    .action(async (opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      const webhookId = parseId('--id', opts.id);
      const query = pageQuery(opts);

      let response: DeliveryListResponse;
      try {
        response = await apiRequest<DeliveryListResponse>(`/apps/${appId}/webhooks/${webhookId}/deliveries?${query.toString()}`);
      } catch (error) {
        annotateForbidden(error, appId, 'view');
        throw error;
      }

      if (!response.data?.length) {
        console.log('No deliveries found.');
        return;
      }

      console.table(
        response.data.map((delivery) => ({
          id: delivery.id,
          event_id: cell(delivery.event_id),
          status: cell(delivery.status),
          attempts: cell(delivery.attempts),
          last_status_code: cell(delivery.last_status_code),
          last_error_code: cell(delivery.last_error_code),
          next_attempt_at: cell(delivery.next_attempt_at),
          created_at: cell(delivery.created_at),
        })),
      );
      console.log(`Total: ${response.meta?.total ?? '-'}`);
    });

  deliveries
    .command('inspect')
    .description('Show one delivery attempt')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('-i, --id <id>', 'Webhook subscription ID')
    .requiredOption('-d, --delivery <id>', 'Delivery ID')
    .action(async (opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      const webhookId = parseId('--id', opts.id);
      const deliveryId = parseId('--delivery', opts.delivery);
      let response: DeliveryResponse;
      try {
        response = await apiRequest<DeliveryResponse>(`/apps/${appId}/webhooks/${webhookId}/deliveries/${deliveryId}`);
      } catch (error) {
        annotateForbidden(error, appId, 'view');
        throw error;
      }
      printDelivery(response.data);
    });

  deliveries
    .command('retry')
    .description('Manually retry a failed delivery (only a failed or cancelled delivery is retryable)')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('-i, --id <id>', 'Webhook subscription ID')
    .requiredOption('-d, --delivery <id>', 'Delivery ID')
    .action(async (opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      const webhookId = parseId('--id', opts.id);
      const deliveryId = parseId('--delivery', opts.delivery);
      let response: DeliveryResponse;
      try {
        response = await apiRequest<DeliveryResponse>(
          `/apps/${appId}/webhooks/${webhookId}/deliveries/${deliveryId}/retry`,
          { method: 'POST' },
        );
      } catch (error) {
        annotateForbidden(error, appId, 'manage');
        if (error instanceof ApiError && error.status === 409) {
          error.hint = 'Only a failed or cancelled delivery can be retried; a delivered or in-flight one cannot.';
        }
        throw error;
      }
      console.log(`Re-enqueued delivery ${deliveryId} for webhook ${webhookId} on app ${appId}.`);
      printDelivery(response.data);
    });

  webhook
    .command('test')
    .description('Enqueue a synthetic signed test delivery to a subscription')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('-i, --id <id>', 'Webhook subscription ID')
    .action(async (opts) => {
      ensureLoggedIn();
      const appId = parseId('--app', opts.app);
      const webhookId = parseId('--id', opts.id);
      let response: TestResponse;
      try {
        response = await apiRequest<TestResponse>(`/apps/${appId}/webhooks/${webhookId}/test`, { method: 'POST' });
      } catch (error) {
        annotateForbidden(error, appId, 'manage');
        throw error;
      }
      console.log(`Enqueued a test delivery for webhook ${webhookId} on app ${appId}.`);
      printDelivery(response.data.delivery);
    });
}
