import inquirer from 'inquirer';
import { loadConfig, saveConfig } from '../config.js';
import { apiRequest } from '../api.js';
import type { Command } from 'commander';

interface TokenResponse {
  success: boolean;
  data: {
    token: string;
    user: { id: number; name: string; email: string };
  };
}

export function loginCommand(program: Command): void {
  program
    .command('login')
    .description('Log in to Mozia (stores token in ~/.mozia/config.json)')
    .option('-s, --server <url>', 'Mozia server URL', 'http://localhost:8000')
    .option('-e, --email <email>', 'Email (optional, will prompt if not set)')
    .option('-p, --password <password>', 'Password (optional, will prompt if not set)')
    .action(async (opts) => {
      let email = opts.email;
      let password = opts.password;

      if (!email || !password) {
        const answers = await inquirer.prompt([
          { type: 'input', name: 'email', message: 'Email:', when: () => !email },
          { type: 'password', name: 'password', message: 'Password:', when: () => !password },
        ]);
        email = email ?? answers.email;
        password = password ?? answers.password;
      }

      const config = loadConfig();
      config.serverURL = opts.server;
      saveConfig(config);

      const res = await apiRequest<TokenResponse>('/cli/token', {
        method: 'POST',
        body: { email, password },
        noAuth: true,
      });

      if (!res.success || !res.data?.token) {
        console.error('Login failed.');
        process.exit(1);
      }

      config.token = res.data.token;
      saveConfig(config);

      console.log(`Logged in as ${res.data.user.email}`);
    });
}
