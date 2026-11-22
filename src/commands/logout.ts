import { getConfigPath, loadConfig, saveConfig } from '../config.js';
import type { Command } from 'commander';

export function logoutCommand(program: Command): void {
  program
    .command('logout')
    .description('Remove the stored token from this machine (Core 1.0 cannot revoke it server-side)')
    .action(() => {
      const config = loadConfig();

      if (!config.token) {
        console.log('Not logged in: no token is stored.');
        return;
      }

      // saveConfig replaces the file atomically with one that has no token, so no partial
      // or backup copy holding the token is left in the directory. The old blocks are freed
      // by the filesystem, not overwritten: on SSDs and copy-on-write filesystems (APFS,
      // btrfs) an in-place overwrite would not reach them either.
      saveConfig({ serverURL: config.serverURL });

      console.log(`Logged out: the token was removed from ${getConfigPath()}.`);
      console.log(
        'The token is not revoked on the server: Mozia Core 1.0 has no endpoint for that, and CLI tokens do not expire.',
      );
      console.log(
        'It stays valid until your next `mozia login`, which replaces it. If it may have leaked, run mozia login now.',
      );
    });
}
