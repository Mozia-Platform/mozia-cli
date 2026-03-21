import { apiRequest } from '../api.js';
import { loadConfig } from '../config.js';
import type { Command } from 'commander';

interface PushResponse {
  success: boolean;
  data: { queued: number; message: string };
}

export function pushCommand(program: Command): void {
  const push = program
    .command('push')
    .description('Send push notifications');

  push
    .command('send')
    .description('Send a push notification')
    .requiredOption('-a, --app <id>', 'App ID')
    .requiredOption('-t, --title <title>', 'Notification title')
    .requiredOption('-b, --body <body>', 'Notification body')
    .option('-u, --users <ids>', 'Comma-separated user IDs')
    .option('-C, --channels <channels>', 'Comma-separated channel names')
    .action(async (opts) => {
      ensureLoggedIn();

      const body: Record<string, unknown> = {
        title: opts.title,
        body: opts.body,
      };

      if (opts.users) {
        body.user_ids = opts.users.split(',').map((s: string) => parseInt(s.trim(), 10));
      }
      if (opts.channels) {
        body.channels = opts.channels.split(',').map((s: string) => s.trim());
      }

      const res = await apiRequest<PushResponse>(`/apps/${opts.app}/push/send`, {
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
