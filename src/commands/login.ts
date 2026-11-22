import { getConfigPath, loadConfig, saveConfig } from '../config.js';
import { apiRequest } from '../api.js';
import { registerSecret } from '../redact.js';
import { isLoopback, parseServerURL } from '../validate.js';
import type { Command } from 'commander';

interface TokenResponse {
  success: boolean;
  data: {
    token: string;
    user: { id: number; name: string; email: string };
  };
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  // Strip exactly one trailing newline, as `echo` or a here-string adds it.
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
}

export function loginCommand(program: Command): void {
  program
    .command('login')
    .description('Log in to Mozia (stores a token in ~/.mozia/config.json, readable only by you)')
    .option('-s, --server <url>', 'Mozia server URL (default: the stored server, else http://localhost:8000)')
    .option('-e, --email <email>', 'Email (or MOZIA_EMAIL; prompted on a terminal if missing)')
    .option('--password-stdin', 'Read the password from standard input (for scripts and CI)')
    .option('-p, --password <password>', 'Password (visible to other processes; prefer --password-stdin or MOZIA_PASSWORD)')
    .addHelpText(
      'after',
      '\nThe token does not expire and Mozia Core 1.0 has no endpoint to revoke it; logging in\n' +
        'again replaces the previous CLI token for your account. Without a terminal, give the\n' +
        'email with --email or MOZIA_EMAIL and the password with --password-stdin or MOZIA_PASSWORD.',
    )
    .action(async (opts) => {
      // Check the credential store first: never send a password to get a token that could
      // not then be kept safely.
      const config = loadConfig();
      const serverURL = parseServerURL(opts.server ?? config.serverURL);

      let email: string | undefined = opts.email || process.env.MOZIA_EMAIL || undefined;
      let password: string | undefined;

      if (opts.passwordStdin) {
        if (opts.password !== undefined) {
          console.error('Choose one of --password and --password-stdin.');
          process.exit(1);
        }
        password = await readStdin();
      } else if (opts.password !== undefined) {
        password = opts.password;
        console.error('Warning: a password given with --password is visible to other processes and may stay in your shell history.');
      } else if (process.env.MOZIA_PASSWORD) {
        password = process.env.MOZIA_PASSWORD;
      }
      if (password) registerSecret(password);

      if (!email || !password) {
        if (!process.stdin.isTTY || opts.passwordStdin) {
          console.error('Missing credentials and there is no terminal to prompt on.');
          console.error('Pass --email (or MOZIA_EMAIL) and --password-stdin (or MOZIA_PASSWORD).');
          process.exit(1);
        }
        // Loaded only when a prompt is needed: importing it costs most of the CLI's start-up.
        const { default: inquirer } = await import('inquirer');
        const answers = await inquirer.prompt([
          { type: 'input', name: 'email', message: 'Email:', when: () => !email },
          { type: 'password', name: 'password', message: 'Password:', mask: '*', when: () => !password },
        ]);
        email = email ?? answers.email;
        password = password ?? answers.password;
      }

      if (!email || !password) {
        console.error('An email and a password are required.');
        process.exit(1);
      }

      if (serverURL.startsWith('http://') && !isLoopback(serverURL)) {
        console.error(`Warning: ${serverURL} uses plain HTTP; your password and token cross the network unencrypted. Use https:// for anything but a local server.`);
      }

      const res = await apiRequest<TokenResponse>('/cli/token', {
        method: 'POST',
        body: { email, password },
        noAuth: true,
        serverURL,
      });

      if (!res.success || typeof res.data?.token !== 'string' || res.data.token === '') {
        console.error('Login failed: the server did not return a token.');
        process.exit(1);
      }

      registerSecret(res.data.token);
      // Server and token are stored together, and only now that the login has succeeded.
      saveConfig({ serverURL, token: res.data.token });

      console.log(`Logged in as ${res.data.user?.email ?? email} on ${serverURL}`);
      console.log(`Token stored in ${getConfigPath()}`);
    });
}
