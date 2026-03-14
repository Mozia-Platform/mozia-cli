import { loadConfig, saveConfig } from '../config.js';
import type { Command } from 'commander';

export function logoutCommand(program: Command): void {
  program
    .command('logout')
    .description('Clear stored credentials')
    .action(() => {
      const config = loadConfig();
      delete config.token;
      saveConfig(config);
      console.log('Logged out.');
    });
}
