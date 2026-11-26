import { getConfigPath, loadConfig, saveConfig } from '../config.js';
import { ApiError, NetworkError, apiRequest } from '../api.js';
import { redact } from '../redact.js';
import type { Command } from 'commander';

export function logoutCommand(program: Command): void {
  program
    .command('logout')
    .description('Revoke the stored token on the server, then remove it from this machine')
    .addHelpText(
      'after',
      '\nThe server is asked first (DELETE /api/cli/token); Mozia Core 1.0.0 and later revoke the token\n' +
        'there. If the server cannot revoke it (it is unreachable, or an older server has no revoke\n' +
        'endpoint), the token is still removed from this machine, and mozia says that it was not\n' +
        'revoked on the server.',
    )
    .action(async () => {
      const config = loadConfig();

      if (!config.token) {
        console.log('Not logged in: no token is stored.');
        return;
      }

      // Revoke first, while the token is still stored: removing it locally first would leave
      // nothing to retry with. Whatever the answer, the local copy is removed afterwards.
      let revoked = false;
      let alreadyInvalid = false;
      let reason = '';
      try {
        await apiRequest('/cli/token', { method: 'DELETE', serverURL: config.serverURL, warnExpired: false });
        revoked = true;
      } catch (error) {
        if (error instanceof ApiError) {
          if (error.status === 401) {
            alreadyInvalid = true;
          } else if (error.status === 404 || error.status === 405) {
            reason = 'this server cannot revoke CLI tokens (it has no revoke endpoint; Mozia Core 1.0.0 and later have one)';
          } else {
            reason = redact(`the server refused: ${error.message} (HTTP ${error.status}${error.code ? `, ${error.code}` : ''})`);
          }
        } else if (error instanceof NetworkError) {
          console.error(redact(error.message));
          reason = 'the server could not be reached';
        } else {
          throw error;
        }
      }

      // saveConfig replaces the file atomically with one that has no token, so no partial
      // or backup copy holding the token is left in the directory. The old blocks are freed
      // by the filesystem, not overwritten: on SSDs and copy-on-write filesystems (APFS,
      // btrfs) an in-place overwrite would not reach them either.
      saveConfig({ serverURL: config.serverURL });

      if (revoked) {
        console.log(`Logged out: the token was revoked on the server and removed from ${getConfigPath()}.`);
        return;
      }
      if (alreadyInvalid) {
        console.log(
          `Logged out: the server no longer accepted the token (it had already expired or been revoked); removed it from ${getConfigPath()}.`,
        );
        return;
      }
      const until = config.tokenExpiresAt
        ? `until it expires (${new Date(config.tokenExpiresAt).toISOString()}) or your next \`mozia login\` replaces it`
        : 'until your next `mozia login` replaces it';
      console.log(`Logged out: the token was removed from ${getConfigPath()}.`);
      console.log(`The token was not revoked on the server: ${reason}.`);
      console.log(`It stays valid ${until}. If it may have leaked, run mozia login now.`);
    });
}
