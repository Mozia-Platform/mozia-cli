import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
} from 'node:fs';
import { join, posix, win32 } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { registerSecret } from './redact.js';

export const DEFAULT_SERVER_URL = 'http://localhost:8000';
const CONFIG_FILE_NAME = 'config.json';

export interface CliConfig {
  serverURL: string;
  token?: string;
  /** When the server said the token expires (ISO-8601, UTC). Absent: no expiry was given. */
  tokenExpiresAt?: string;
}

/** An ISO-8601 instant as stored, or undefined for anything that is not a date. */
export function parseExpiry(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return undefined;
  return Number.isFinite(Date.parse(value)) ? value : undefined;
}

/** Whether a stored expiry has passed. A token without one never counts as expired here. */
export function isExpired(config: Pick<CliConfig, 'tokenExpiresAt'>, now: number = Date.now()): boolean {
  const at = config.tokenExpiresAt === undefined ? NaN : Date.parse(config.tokenExpiresAt);
  return Number.isFinite(at) && at <= now;
}

/**
 * The credential store could not be read or written safely: a symbolic link, a file owned
 * by someone else, permissions that cannot be restricted, or a failed write. The CLI exits
 * with `exitCode` and nothing is written.
 */
export class CredentialStorageError extends Error {
  readonly exitCode = 4;

  constructor(message: string) {
    super(message);
    this.name = 'CredentialStorageError';
  }
}

/**
 * Overrides for tests; production callers pass nothing. `platform` selects the POSIX or the
 * Windows behaviour, `uid` the owner every path must have (POSIX), `warn` where notices go.
 */
export interface StorageOptions {
  dir?: string;
  platform?: NodeJS.Platform;
  uid?: number;
  warn?: (message: string) => void;
}

interface Resolved {
  dir: string;
  file: string;
  posixModes: boolean;
  uid: number | undefined;
  warn: (message: string) => void;
}

/**
 * `MOZIA_CONFIG_DIR`, or `.mozia` in the user's home directory. On Windows `homedir()` is
 * the user profile (`%USERPROFILE%`), which only that user and administrators can open by
 * default.
 */
export function resolveConfigDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  const path = platform === 'win32' ? win32 : posix;
  const override = env.MOZIA_CONFIG_DIR;
  if (override !== undefined && override !== '') {
    return path.resolve(override);
  }
  return path.join(home, '.mozia');
}

export function getConfigPath(options: StorageOptions = {}): string {
  return resolve(options).file;
}

function resolve(options: StorageOptions): Resolved {
  const platform = options.platform ?? process.platform;
  const dir = options.dir ?? resolveConfigDir(process.env, platform);
  return {
    dir,
    // Real filesystem paths use this OS's separator, whatever `platform` was injected.
    file: join(dir, CONFIG_FILE_NAME),
    posixModes: platform !== 'win32',
    uid: options.uid ?? process.getuid?.(),
    warn: options.warn ?? ((message) => process.stderr.write(`Warning: ${message}\n`)),
  };
}

// O_NOFOLLOW / O_DIRECTORY do not exist on Windows; there the lstat checks stand alone.
const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const O_DIRECTORY = constants.O_DIRECTORY ?? 0;

const octal = (mode: number | bigint): string => (Number(mode) & 0o777).toString(8).padStart(4, '0');

/**
 * Whether two stats describe the same file. Every stat here is taken with `bigint: true`:
 * an NTFS file id is 64 bits, and as a Number two different ids above 2^53 can compare
 * equal, which would let a swapped file pass the check. Exported for tests.
 */
export function sameFile(a: Pick<BigIntStats, 'dev' | 'ino'>, b: Pick<BigIntStats, 'dev' | 'ino'>): boolean {
  return a.ino === b.ino && a.dev === b.dev;
}

function errnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function lstatOrNull(path: string): BigIntStats | null {
  try {
    return lstatSync(path, { bigint: true });
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return null;
    throw new CredentialStorageError(`Cannot inspect ${path} (${errnoCode(error) ?? 'error'}).`);
  }
}

function refuseLink(path: string, what: string): never {
  throw new CredentialStorageError(
    `${path} is a symbolic link. mozia does not read or write credentials through a link; ` +
      `replace it with a real ${what} (or point MOZIA_CONFIG_DIR at one) and run mozia login again.`,
  );
}

/**
 * Checks (and with `create`, makes) the config directory: a real directory, not a link,
 * owned by this user, and not open to group or others (restricted to 0700 with a warning).
 * The permission check runs on a descriptor opened with O_NOFOLLOW, so the directory cannot
 * be swapped for a link between the check and the chmod. Returns false if it does not exist.
 */
function secureDirectory(r: Resolved, create: boolean): boolean {
  let st = lstatOrNull(r.dir);

  if (st === null) {
    if (!create) return false;
    try {
      // `mode` applies to every directory created here, and a umask can only remove bits.
      mkdirSync(r.dir, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw new CredentialStorageError(
        `Could not create ${r.dir} (${errnoCode(error) ?? 'error'}). Nothing was saved.`,
      );
    }
    st = lstatOrNull(r.dir);
    if (st === null) {
      throw new CredentialStorageError(`${r.dir} disappeared while it was being created. Nothing was saved.`);
    }
  }

  if (st.isSymbolicLink()) refuseLink(r.dir, 'directory');
  if (!st.isDirectory()) {
    throw new CredentialStorageError(`${r.dir} exists and is not a directory.`);
  }
  if (!r.posixModes) return true;

  let fd: number;
  try {
    fd = openSync(r.dir, constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  } catch (error) {
    if (errnoCode(error) === 'ELOOP') refuseLink(r.dir, 'directory');
    throw new CredentialStorageError(`Cannot open ${r.dir} (${errnoCode(error) ?? 'error'}).`);
  }

  try {
    const held = fstatSync(fd, { bigint: true });
    if (!held.isDirectory() || !sameFile(held, st)) {
      throw new CredentialStorageError(`${r.dir} changed while it was being checked. Nothing was read or written.`);
    }
    if (r.uid !== undefined && Number(held.uid) !== r.uid) {
      throw new CredentialStorageError(
        `${r.dir} belongs to another user (uid ${held.uid}); mozia will not keep credentials in it.`,
      );
    }
    if (Number(held.mode) & 0o077) {
      try {
        fchmodSync(fd, 0o700);
      } catch (error) {
        throw new CredentialStorageError(
          `${r.dir} is accessible by other users (mode ${octal(held.mode)}) and could not be ` +
            `restricted to 0700 (${errnoCode(error) ?? 'error'}). Nothing was read or written.`,
        );
      }
      r.warn(`${r.dir} was accessible by other users (mode ${octal(held.mode)}); restricted it to 0700.`);
    }
  } finally {
    closeSync(fd);
  }
  return true;
}

/**
 * Reads the config file: not a link, a regular file owned by this user, restricted to 0600
 * (with a warning) if it was readable by others. Null when there is no file.
 */
function readSecureFile(r: Resolved): string | null {
  if (!secureDirectory(r, false)) return null;

  const st = lstatOrNull(r.file);
  if (st === null) return null;
  if (st.isSymbolicLink()) refuseLink(r.file, 'file');
  if (!st.isFile()) {
    throw new CredentialStorageError(`${r.file} exists and is not a regular file.`);
  }

  let fd: number;
  try {
    fd = openSync(r.file, constants.O_RDONLY | O_NOFOLLOW);
  } catch (error) {
    if (errnoCode(error) === 'ELOOP') refuseLink(r.file, 'file');
    throw new CredentialStorageError(`Cannot open ${r.file} (${errnoCode(error) ?? 'error'}).`);
  }

  try {
    const held = fstatSync(fd, { bigint: true });
    if (!held.isFile() || !sameFile(held, st)) {
      throw new CredentialStorageError(`${r.file} changed while it was being read.`);
    }
    if (r.posixModes) {
      if (r.uid !== undefined && Number(held.uid) !== r.uid) {
        throw new CredentialStorageError(
          `${r.file} belongs to another user (uid ${held.uid}); mozia will not use credentials from it.`,
        );
      }
      if (Number(held.mode) & 0o077) {
        try {
          fchmodSync(fd, 0o600);
        } catch (error) {
          throw new CredentialStorageError(
            `${r.file} is readable by other users (mode ${octal(held.mode)}) and could not be ` +
              `restricted to 0600 (${errnoCode(error) ?? 'error'}).`,
          );
        }
        r.warn(
          `${r.file} was readable by other users (mode ${octal(held.mode)}); restricted it to 0600. ` +
            'If anyone else could have read it, run mozia login to replace the token.',
        );
      }
    }
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Writes the config file atomically: a new temp file in the same directory, created 0600 by
 * open() itself (O_CREAT|O_EXCL|O_NOFOLLOW, so it can neither exist already nor be a link),
 * fsync-ed, then renamed over the old file. A reader sees the old file or the new one, never
 * a partial one, and no copy of the old contents is left behind. On any failure the temp
 * file is removed, the old file is untouched, and CredentialStorageError is thrown.
 */
function writeSecureFile(r: Resolved, contents: string): void {
  secureDirectory(r, true);

  const existing = lstatOrNull(r.file);
  if (existing !== null) {
    if (existing.isSymbolicLink()) refuseLink(r.file, 'file');
    if (!existing.isFile()) {
      throw new CredentialStorageError(`${r.file} exists and is not a regular file. Nothing was saved.`);
    }
    if (r.posixModes && r.uid !== undefined && Number(existing.uid) !== r.uid) {
      throw new CredentialStorageError(
        `${r.file} belongs to another user (uid ${existing.uid}); mozia will not replace it.`,
      );
    }
  }

  const temp = join(r.dir, `.${CONFIG_FILE_NAME}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`);
  let fd: number | undefined;

  try {
    fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW, 0o600);
    // The umask can only have removed bits from 0600; make it exactly 0600 on our own fd.
    if (r.posixModes) fchmodSync(fd, 0o600);
    writeFileSync(fd, contents, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameOver(temp, r.file, r.posixModes);
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already failing */ }
    }
    try { unlinkSync(temp); } catch { /* never created, or already renamed */ }
    if (error instanceof CredentialStorageError) throw error;
    throw new CredentialStorageError(
      `Could not write ${r.file} securely (${errnoCode(error) ?? 'error'}). Nothing was saved.`,
    );
  }

  if (r.posixModes) {
    // Make the rename itself durable. Not every filesystem allows fsync on a directory.
    try {
      const dirFd = openSync(r.dir, constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
      try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
    } catch { /* best effort */ }
  }
}

function renameOver(from: string, to: string, posixModes: boolean): void {
  // On Windows a rename onto a file another process has open fails transiently
  // (antivirus, indexer); retry briefly. POSIX rename replaces atomically.
  const attempts = posixModes ? 1 : 5;
  for (let attempt = 1; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      const code = errnoCode(error);
      if (attempt >= attempts || !(code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * attempt);
    }
  }
}

export function loadConfig(options: StorageOptions = {}): CliConfig {
  const r = resolve(options);
  const raw = readSecureFile(r);
  if (raw === null) return { serverURL: DEFAULT_SERVER_URL };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    // Never echo the contents: a damaged file may still hold the token.
    r.warn(`${r.file} is not valid JSON; ignoring it. Run mozia login to write a new one.`);
    return { serverURL: DEFAULT_SERVER_URL };
  }

  const { serverURL, token, tokenExpiresAt } = parsed as Record<string, unknown>;
  const config: CliConfig = {
    serverURL: typeof serverURL === 'string' && serverURL !== '' ? serverURL : DEFAULT_SERVER_URL,
  };
  if (typeof token === 'string' && token !== '') {
    config.token = token;
    registerSecret(token);
    // An expiry belongs to its token: it is only read, and only kept, next to one.
    const expiry = parseExpiry(tokenExpiresAt);
    if (expiry !== undefined) config.tokenExpiresAt = expiry;
  }
  return config;
}

export function saveConfig(config: CliConfig, options: StorageOptions = {}): void {
  const r = resolve(options);
  const stored: CliConfig = { serverURL: config.serverURL };
  if (config.token) {
    stored.token = config.token;
    registerSecret(config.token);
    const expiry = parseExpiry(config.tokenExpiresAt);
    if (expiry !== undefined) stored.tokenExpiresAt = expiry;
  }

  writeSecureFile(r, `${JSON.stringify(stored, null, 2)}\n`);

  if (!r.posixModes && stored.token) {
    r.warn(
      `On Windows mozia does not change file ACLs: ${r.file} is protected only by the default ` +
        'permissions of your user profile. Keep the profile private, or set MOZIA_CONFIG_DIR to a ' +
        'folder only you can open.',
    );
  }
}
