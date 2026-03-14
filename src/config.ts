import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import { dirname, join } from 'path';
import { homedir } from 'os';

export interface CliConfig {
  serverURL: string;
  token?: string;
}

const CONFIG_DIR = process.env.MOZIA_CONFIG_DIR ?? join(homedir(), '.mozia');
const CONFIG_FILE = join(CONFIG_DIR, 'config.json');

export function getConfigPath(): string {
  return CONFIG_FILE;
}

export function loadConfig(): CliConfig {
  try {
    const data = readFileSync(CONFIG_FILE, 'utf-8');
    return JSON.parse(data) as CliConfig;
  } catch {
    return { serverURL: 'http://localhost:8000' };
  }
}

export function saveConfig(config: CliConfig): void {
  mkdirSync(dirname(CONFIG_FILE), { recursive: true });
  writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), 'utf-8');
}
