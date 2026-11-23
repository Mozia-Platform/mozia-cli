import { apiRequest } from '../api.js';
import { loadConfig } from '../config.js';
import { parseId, parseIdList } from '../validate.js';
import type { Command } from 'commander';

interface PushResponse {
  success: boolean;
  data: { queued: number; message: string };
}

const UNAVAILABLE =
  '\nNot available on Mozia Core 1.0: with the dashboard login this CLI uses, the server answers\n' +
  '501 PUSH_UNAVAILABLE and queues nothing (so does a REST key). The command is kept for servers\n' +
  'that provide push; on Core 1.0 it exits 1.';

export function pushCommand(program: Command): void {
  const push = program
    .command('push')
    .description('Send push notifications (not available on Mozia Core 1.0)')
    .addHelpText('after', UNAVAILABLE);

  push
    .command('send')
    .description('Send a push notification (not available on Mozia Core 1.0: 501 PUSH_UNAVAILABLE)')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('-t, --title <title>', 'Notification title')
    .requiredOption('-b, --body <body>', 'Notification body')
    .option('-u, --users <ids>', 'Comma-separated user IDs')
    .option('-C, --channels <channels>', 'Comma-separated channel names')
    .addHelpText('after', UNAVAILABLE)
    .action(async (opts) => {
      ensureLoggedIn();

      const appId = parseId('--app', opts.app);
      const body: Record<string, unknown> = {
        title: opts.title,
        body: opts.body,
      };

      if (opts.users) {
        body.user_ids = parseIdList('--users', opts.users);
      }
      if (opts.channels) {
        body.channels = opts.channels.split(',').map((s: string) => s.trim());
      }

      const res = await apiRequest<PushResponse>(`/apps/${appId}/push/send`, {
        method: 'POST',
        body,
      });

      if (res.success && res.data) {
        console.log(res.data.message);
      }
    });
}

function ensureLoggedIn(): void {
  const config = loadConfig();
  if (!config.token) {
    console.error('Not logged in. Run: mozia login');
    process.exit(1);
  }
}
