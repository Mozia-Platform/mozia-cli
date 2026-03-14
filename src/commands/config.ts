import { loadConfig, saveConfig } from '../config.js';
import type { Command } from 'commander';

export function configCommand(program: Command): void {
  const configCmd = program
    .command('config')
    .description('View or update configuration');

  configCmd
    .command('show')
    .description('Show current config')
    .action(() => {
      const config = loadConfig();
      const display = { ...config };
      if (display.token) {
        display.token = `${display.token.slice(0, 10)}...`;
      }
      console.log(JSON.stringify(display, null, 2));
    });

  configCmd
    .command('set-server <url>')
    .description('Set server URL')
    .action((url: string) => {
      const config = loadConfig();
      config.serverURL = url;
      saveConfig(config);
      console.log(`Server URL set to ${url}`);
    });
}
