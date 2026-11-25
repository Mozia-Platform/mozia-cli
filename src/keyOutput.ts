/**
 * How a newly issued app key is shown, shared by `apps create` and `keys create`.
 *
 * A raw key value is written to stdout only, on a line of its own, once. Everything said
 * about it (store it now, keep a server key out of clients, where a redirect put it) goes
 * to stderr, so `mozia apps create ... > keys.txt` captures the values and the terminal
 * still shows the advice. Nothing here writes a value to stderr, to a log or to the config
 * file; `redact()` in index.ts removes value-shaped strings from every error message.
 */

/** The AppKey resource as Core returns it. Older Core (1.0.x) lacks key_hint, status,
 * hash_only and is_identifier; every field is treated as optional. Never carries a value. */
export interface AppKeyItem {
  id?: number;
  app_id?: number;
  name?: string | null;
  key_type?: string;
  key_type_label?: string | null;
  key_hint?: string | null;
  is_secret?: boolean | null;
  is_revoked?: boolean | null;
  is_expired?: boolean | null;
  is_active?: boolean | null;
  status?: string | null;
  scopes?: string[] | null;
  expires_at?: string | null;
  last_used_at?: string | null;
  revoked_at?: string | null;
  created_at?: string | null;
}

export interface IssuedKey {
  key: AppKeyItem;
  raw_key: string;
}

// Which header a key goes in depends on its type and the route group (Core
// docs-site/guide/authentication.md and app/Enums/AppKeyType.php): data routes read
// X-Mozia-App-Key, management routes read only X-Mozia-Api-Key.
export const PUBLIC_TYPES = new Set(['application_id', 'client_key', 'javascript_key', 'dotnet_key']);
const MANAGEMENT_TYPES = new Set(['admin', 'read', 'write']);

// Anything shaped like a key value. A fingerprint ("mz_rest_…9c1e") never matches.
const VALUE_SHAPE = /mz_[a-z]+_[A-Za-z0-9]{16,}/;

/** Core's is_secret when it sent one; otherwise decided from the type, as older Core did. */
export function isSecretKey(key: AppKeyItem): boolean {
  if (typeof key.is_secret === 'boolean') return key.is_secret;
  return !PUBLIC_TYPES.has(key.key_type ?? '');
}

/** The non-secret fingerprint, or undefined when the server sent none (or sent something
 * that looks like a value, which is not shown). */
export function safeHint(key: AppKeyItem): string | undefined {
  const hint = key.key_hint;
  if (typeof hint !== 'string' || hint === '' || VALUE_SHAPE.test(hint)) return undefined;
  return hint;
}

export function keyLabel(key: AppKeyItem): string {
  for (const candidate of [key.name, key.key_type_label, key.key_type]) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate;
  }
  return 'App key';
}

export function keyUsageHint(keyType: string): string {
  if (PUBLIC_TYPES.has(keyType)) {
    return 'Public client key: use it as the SDK appKey / X-Mozia-App-Key header in apps and browsers. ' +
      'It cannot call management routes.';
  }
  if (MANAGEMENT_TYPES.has(keyType)) {
    return 'Secret management key: send it as X-Mozia-Api-Key on app management routes, from servers only. Never ship it in a client.';
  }
  if (keyType === 'webhook_key') {
    return 'Secret webhook key: use it to verify webhook signatures, on servers only. Never ship it in a client.';
  }
  return 'Secret server key: never ship it in a client. Send it as X-Mozia-App-Key on data routes ' +
    '(records, files, auth) or as X-Mozia-Api-Key on management routes its type allows.';
}

/** The issued keys in a create response that can be shown: a key object and a string value. */
export function issuedKeys(value: unknown): IssuedKey[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is IssuedKey =>
    item !== null && typeof item === 'object'
    && typeof (item as IssuedKey).raw_key === 'string' && (item as IssuedKey).raw_key !== ''
    && (item as IssuedKey).key !== null && typeof (item as IssuedKey).key === 'object');
}

const SHOWN_ONCE = 'Shown once — store it now; if you lose it, rotate the key.';
const SERVER_KEY_WARNING = 'Server key — never put it in a browser or mobile app.';

function stderr(line: string): void {
  process.stderr.write(`${line}\n`);
}

/** The stderr lines that follow printed values: once-only, and where a redirect put them. */
export function printShownOnceNotes(count: number): void {
  stderr(SHOWN_ONCE);
  if (!process.stdout.isTTY) {
    stderr(count === 1
      ? 'Note: stdout is not a terminal; the key value was written to stdout (wherever it is redirected or piped).'
      : 'Note: stdout is not a terminal; the key values were written to stdout (wherever it is redirected or piped).');
  }
}

/**
 * `apps create`: each initial key as a heading, the value on its own line and the
 * fingerprint, all on stdout; a secret key's warning on stderr right after it.
 */
export function printInitialKeys(keys: IssuedKey[]): void {
  for (const { key, raw_key: raw } of keys) {
    const secret = isSecretKey(key);
    const type = key.key_type ?? 'unknown type';
    console.log('');
    console.log(`${secret ? 'Secret' : 'Public'} key: ${keyLabel(key)} (${type})`);
    console.log(raw);
    const hint = safeHint(key);
    if (hint) console.log(`Fingerprint: ${hint}`);
    if (secret) stderr(SERVER_KEY_WARNING);
  }
  console.log('');
  printShownOnceNotes(keys.length);
}

/** `keys create`: the stderr notes for one key whose value was just printed. */
export function printCreatedKeyNotes(key: AppKeyItem): void {
  if (isSecretKey(key)) stderr(SERVER_KEY_WARNING);
  printShownOnceNotes(1);
}
