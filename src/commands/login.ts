import { getConfigPath, loadConfig, parseExpiry, saveConfig } from '../config.js';
import { ApiError, apiRequest } from '../api.js';
import { registerSecret } from '../redact.js';
import { isLoopback, parseServerURL } from '../validate.js';
import type { Command } from 'commander';

interface TokenResponse {
  success: boolean;
  data: {
    token: string;
    token_type?: string;
    expires_at?: string;
    user: { id: number; name: string; email: string };
  };
}

/** The second factor, as POST /api/cli/token takes it: exactly one of the two fields. */
type SecondFactor = { code: string } | { recovery_code: string };

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

/**
 * Standard input as `--password-stdin` reads it: the password on line 1 and, for an account
 * with two-factor authentication, the code (or recovery code) on line 2. A trailing newline
 * or CRLF is not part of either value.
 */
async function readStdin(): Promise<{ password: string; second?: string }> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const lines = Buffer.concat(chunks).toString('utf8').split('\n').map((line) => line.replace(/\r$/, ''));
  const [password = '', second, ...rest] = lines;
  if (rest.some((line) => line.trim() !== '')) {
    fail('Standard input for --password-stdin has more than two lines: line 1 is the password, line 2 the two-factor code.');
  }
  const code = second?.trim();
  return { password, second: code ? code : undefined };
}

const NO_TERMINAL_FOR_CODE =
  'This account uses two-factor authentication, and there is no terminal to ask for the code on.\n' +
  'Give the password and the code with --password-stdin: the password on line 1 and the 6-digit\n' +
  'code on the second line of standard input (with --recovery-code, a recovery code on the second line).';

/** A 6-digit authenticator code, spaces allowed ("482 913"); anything else is refused here. */
function totp(raw: string): SecondFactor {
  const code = raw.replace(/\s+/g, '');
  registerSecret(code);
  if (!/^[0-9]{6}$/.test(code)) fail('The two-factor code must be 6 digits. Nothing was sent.');
  return { code };
}

function recovery(raw: string): SecondFactor {
  const value = raw.trim();
  registerSecret(value);
  if (value === '') fail('A recovery code is required. Nothing was sent.');
  return { recovery_code: value };
}

/** Asks on the terminal without echoing what is typed: each character shows as '*'. */
async function promptSecondFactor(recoveryOnly: boolean): Promise<SecondFactor> {
  const { default: inquirer } = await import('inquirer');
  if (!recoveryOnly) {
    const { code } = await inquirer.prompt([
      { type: 'password', name: 'code', mask: '*', message: 'Two-factor code (6 digits; press Enter to use a recovery code):' },
    ]);
    if (typeof code === 'string' && code.trim() !== '') return totp(code);
  }
  const { value } = await inquirer.prompt([{ type: 'password', name: 'value', mask: '*', message: 'Recovery code:' }]);
  return recovery(typeof value === 'string' ? value : '');
}

export function loginCommand(program: Command): void {
  program
    .command('login')
    .description('Log in to Mozia (stores a token in ~/.mozia/config.json, readable only by you)')
    .option('-s, --server <url>', 'Mozia server URL (default: the stored server, else http://localhost:8000)')
    .option('-e, --email <email>', 'Email (or MOZIA_EMAIL; prompted on a terminal if missing)')
    .option('--password-stdin', 'Read the password from line 1 of standard input, and a two-factor code from line 2 (for scripts and CI)')
    .option('-p, --password <password>', 'Password (visible to other processes; prefer --password-stdin or MOZIA_PASSWORD)')
    .option('--recovery-code', 'Use a two-factor recovery code instead of a 6-digit code (asked on the terminal, or line 2 of --password-stdin)')
    .addHelpText(
      'after',
      '\nTwo-factor authentication: if the account has it, mozia asks for the 6-digit code on the\n' +
        'terminal, masked as * (press Enter there to use a recovery code instead). Without a\n' +
        'terminal, use --password-stdin and put the code on the second line of standard input\n' +
        '(line 1 is the password); with --recovery-code the second line is a recovery code. Codes\n' +
        'are never taken as command-line arguments, never printed, and only sent when the server asks.\n' +
        '\nMozia Core 1.0.0 and later give each CLI token an expiry (30 days by default), report it at\n' +
        'login, and revoke the token on the server when you run `mozia logout`. On an older server that\n' +
        'reports no expiry, logging in again replaces the previous CLI token for your account. Without a\n' +
        'terminal, give the email with --email or MOZIA_EMAIL and the password with --password-stdin or\n' +
        'MOZIA_PASSWORD.',
    )
    .action(async (opts) => {
      // Check the credential store first: never send a password to get a token that could
      // not then be kept safely.
      const config = loadConfig();
      const serverURL = parseServerURL(opts.server ?? config.serverURL);

      let email: string | undefined = opts.email || process.env.MOZIA_EMAIL || undefined;
      let password: string | undefined;
      let stdinSecond: string | undefined;

      if (opts.passwordStdin) {
        if (opts.password !== undefined) fail('Choose one of --password and --password-stdin.');
        const input = await readStdin();
        password = input.password;
        stdinSecond = input.second;
        // Registered at once, so it is redacted from any message even if it is never sent.
        registerSecret(stdinSecond);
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
          fail('Pass --email (or MOZIA_EMAIL) and --password-stdin (or MOZIA_PASSWORD).');
        }
        // Loaded only when a prompt is needed: importing it costs most of the CLI's start-up.
        const { default: inquirer } = await import('inquirer');
        const answers = await inquirer.prompt([
          { type: 'input', name: 'email', message: 'Email:', when: () => !email },
          { type: 'password', name: 'password', message: 'Password:', mask: '*', when: () => !password },
        ]);
        email = email ?? answers.email;
        password = password ?? answers.password;
        if (password) registerSecret(password);
      }

      if (!email || !password) fail('An email and a password are required.');

      if (serverURL.startsWith('http://') && !isLoopback(serverURL)) {
        console.error(`Warning: ${serverURL} uses plain HTTP; your password and token cross the network unencrypted. Use https:// for anything but a local server.`);
      }

      const requestToken = (second?: SecondFactor) =>
        apiRequest<TokenResponse>('/cli/token', {
          method: 'POST',
          body: { email, password, ...second },
          noAuth: true,
          serverURL,
        });

      let res: TokenResponse;
      try {
        // The first attempt never carries a code: a code is only sent to a server that asks.
        res = await requestToken();
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 401 && error.code === 'TWO_FACTOR_REQUIRED')) throw error;

        let second: SecondFactor;
        if (opts.passwordStdin) {
          if (stdinSecond === undefined) fail(NO_TERMINAL_FOR_CODE);
          second = opts.recoveryCode ? recovery(stdinSecond) : totp(stdinSecond);
        } else if (process.stdin.isTTY) {
          second = await promptSecondFactor(Boolean(opts.recoveryCode));
        } else {
          fail(NO_TERMINAL_FOR_CODE);
        }
        // A refused code (422), a throttled attempt (429) or any other refusal ends here
        // through the shared error output, before anything is stored.
        res = await requestToken(second);
      }

      if (!res.success || typeof res.data?.token !== 'string' || res.data.token === '') {
        fail('Login failed: the server did not return a token.');
      }

      registerSecret(res.data.token);
      const tokenExpiresAt = parseExpiry(res.data.expires_at);
      // Server, token and expiry are stored together, and only now that the login has succeeded.
      saveConfig({ serverURL, token: res.data.token, tokenExpiresAt });

      console.log(`Logged in as ${res.data.user?.email ?? email} on ${serverURL}`);
      console.log(`Token stored in ${getConfigPath()}`);
      console.log(
        tokenExpiresAt === undefined
          ? 'The server set no expiry: this token does not expire. `mozia logout` removes it.'
          : `The token expires ${new Date(tokenExpiresAt).toISOString()}; run mozia login again after that.`,
      );
    });
}
