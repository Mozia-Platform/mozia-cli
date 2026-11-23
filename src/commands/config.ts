import { getConfigPath, isExpired, loadConfig, saveConfig } from '../config.js';
import { parseServerURL } from '../validate.js';
import type { Command } from 'commander';

export function configCommand(program: Command): void {
  const configCmd = program
    .command('config')
    .description('View or update configuration');

  configCmd
    .command('show')
    .description('Show current config (the token is never printed)')
    .action(() => {
      const config = loadConfig();
      const display = {
        serverURL: config.serverURL,
        token: config.token ? `<redacted: ${config.token.length} characters>` : null,
        // Not secret: when the server said the token stops working (null: no expiry given).
        tokenExpiresAt: config.tokenExpiresAt ?? null,
        tokenExpired: config.token ? isExpired(config) : null,
        configFile: getConfigPath(),
      };
      console.log(JSON.stringify(display, null, 2));
    });

  configCmd
    .command('set-server <url>')
    .description('Set server URL (a stored token for a different server is removed)')
    .action((url: string) => {
      const serverURL = parseServerURL(url);
      const config = loadConfig();

      // A token is only good for the server that issued it. Sending it to another one
      // would hand a full dashboard credential to whoever runs that server.
      const sameServer = config.serverURL.replace(/\/+$/, '') === serverURL;
      const droppedToken = Boolean(config.token) && !sameServer;

      saveConfig(droppedToken ? { serverURL } : { serverURL, token: config.token, tokenExpiresAt: config.tokenExpiresAt });
      console.log(`Server URL set to ${serverURL}`);
      if (droppedToken) {
        console.log(`The stored token belonged to ${config.serverURL} and was removed. Run: mozia login`);
      }
    });
}
