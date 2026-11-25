<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/mozia-wordmark-panel.png">
    <img src=".github/assets/mozia-wordmark.png" alt="Mozia" width="320">
  </picture>
</p>

<p align="center">
  <strong>Your Backend. Your Database. Your Hosting.</strong>
</p>

<p align="center">Command-line interface for Mozia — apps, keys, collections and records from a terminal.</p>

---

Mozia Platform CLI for developer workflows and CI/CD.

> **Availability.** npm has **`mozia-cli@0.1.0`**. This source is **0.2.0** and is **not published**.
> The published 0.1.0 does **not** have `mozia collections permissions` (nor `keys` or
> `functions`); everything below describes 0.2.0, so build it from source until it is released.

## Installation

From this source (0.2.0):

```bash
npm ci && npm run build && npm pack
npm install -g ./mozia-cli-0.2.0.tgz
```

The published package is the older 0.1.0, without the permissions command:

```bash
npm install -g mozia-cli   # installs 0.1.0
npx mozia-cli --help       # also runs 0.1.0
```

## Quick start

1. Log in to your Mozia server (prompts for email and password on a terminal):

```bash
mozia login --server https://mozia.example.com
```

   In CI or any script, nothing is prompted; pass the password on standard input:

```bash
printf '%s\n' "$MOZIA_PASSWORD" | mozia login --server https://mozia.example.com --email ci@example.com --password-stdin
```

   If the account has two-factor authentication, `mozia login` asks for the 6-digit code on the
   terminal (see [Two-factor authentication](#two-factor-authentication)).

2. List your apps:

```bash
mozia apps list
```

3. Create an app from a template:

```bash
mozia apps create --name "My Blog" --template blog
```

   On a server with one-time key provisioning, the app comes with a public client key, printed
   right after the app is created (see [App keys](#app-keys)). Store it then: it is never shown
   again. Add `--with-server-key` to get a secret server key (`rest_api_key`) as well.

4. List collections for the app, and see who may reach each one:

```bash
mozia collections list --app 1
```

5. Open a collection — nothing is readable or writable until you do. This needs 0.2.0, and a
   dashboard login that may change the app (see [Collection permissions](#collection-permissions)):

```bash
# signed-in app users
mozia collections permissions --app 1 --collection 1 --app-user create,read

# or readable by anyone holding a public app key
mozia collections permissions --app 1 --collection 1 --public-read
```

6. Create a record:

```bash
mozia records create --app 1 --collection 1 --data '{"title":"Hello Mozia","body":"First post"}'
```

7. Create another app key when you need one — a public client key for an SDK, or a named
   secret server key for a backend:

```bash
mozia keys create --app 1 --type client_key --name "iOS app"
mozia keys create --app 1 --type rest_api_key --name "CI server"
```

8. Query records with filtering and cursor-aware pagination:

```bash
mozia records query --app 1 --collection 1 --limit 10 --skip 0 --order=-createdAt --include-total=false
```

## Commands

| Command | Description |
|---------|-------------|
| `mozia login` | Authenticate (stores a token in ~/.mozia/config.json, readable only by you) |
| `mozia logout` | Revoke the stored token on the server, then remove it from this machine (see below) |
| `mozia config show` | Display current config (the token is shown only as `<redacted: N characters>`, with its expiry) |
| `mozia config set-server <url>` | Set server URL (drops a stored token that belongs to another server) |
| `mozia apps list` | List apps |
| `mozia apps create` | Create an app, optionally with a template; prints the keys the server issues with it (`--with-server-key` adds a secret server key) |
| `mozia keys create` | Create an app key (`--type`, `--name`, `--expires-at`, `--scope`); its value is shown once |
| `mozia keys list` | List app keys: name, type, fingerprint, status and dates — never the values |
| `mozia collections list` | List collections for an app |
| `mozia collections create` | Create a collection |
| `mozia collections permissions` | Show or change which callers may reach a collection's records |
| `mozia records create` | Create a record |
| `mozia records query` | Query records |
| `mozia push send` | Send a push notification — **not available on Mozia Core 1.0**: the server answers 501 and queues nothing |
| `mozia functions deploy` | Deploy Cloud Code functions — **not available on Mozia Core 1.0**: Cloud Code is disabled and nothing is stored |

Run `mozia --help` or `mozia <command> --help` for full options.

## App keys

A key's value is shown once, when it is created, and never again: the server keeps only a hash.
`keys list` shows a non-secret **fingerprint** (`mz_rest_…9c1e`, the type prefix and the last
four characters) to tell keys apart. If you lose a value, rotate the key (in the dashboard, or
`POST /api/apps/{app}/keys/{key}/regenerate`); this CLI has no rotate command.

**`mozia apps create`** prints the keys the server issued with the app before it creates any
template collection, so a later failure cannot lose them. Values go to **stdout**, each on a line
of its own; everything said about them goes to **stderr**:

```text
Created app "My Blog" (id: 12)
Slug: my-blog

Public key: Default client key (client_key)
mz_client_<value>
Fingerprint: mz_client_…4f2a

Secret key: Server key (rest_api_key)          <- only with --with-server-key
mz_rest_<value>
Fingerprint: mz_rest_…9c1e
```

stderr: `Server key — never put it in a browser or mobile app.` after a secret key,
`Shown once — store it now; if you lose it, rotate the key.`, and, when stdout is not a terminal,
a note that the values were written to stdout (so `mozia apps create … > keys.txt` captured them).

- The **public client key** is the SDK `appKey` (`X-Mozia-App-Key`); it is meant to ship in apps
  and browsers. A **server key** is secret: keep it on servers.
- `--with-server-key` is off by default and only then sent to the server.
- An older server (Mozia Core 1.0.x) returns no keys with a new app. mozia says so on stderr —
  `This server did not return a key; create one with: mozia keys create --app <id> --type client_key`
  — and exits 0.

**`mozia keys create`** keeps its `Raw key: <value>` line on stdout, and adds `Name:` and
`Fingerprint:` when the server returns them (older servers ignore `--name` and name the key after
its type). The same notes go to stderr.

**`mozia keys list`** shows `id`, `name`, `type`, `fingerprint`, `status`
(`active`/`expired`/`revoked`), `created_at`, `expires_at` and, when the server reports it,
`last_used_at`. A field an older server does not send is shown as `-`. Listing keys needs the
key-management permission on the app; without it the server answers 403 and mozia says so and
exits 1.

Values never reach stderr, error messages, logs or the config file: error output is redacted, and
neither command writes to `~/.mozia`.

## Collection permissions

`mozia collections permissions` writes a collection's two access maps on the server
(`PUT /api/apps/{app}/collections/{collection}`). Three different things are easy to confuse:

| | What it controls | Changed by this command? |
|---|---|---|
| **Collection access** | Whether *signed-in app users* (`--app-user`) and *holders of a public app key* (`--public-read`) may reach this collection's records at all | **Yes** |
| **Dashboard access** | Who may run this command: the app owner, a super admin, or a member whose role has `app.update` (the built-in Admin role; Editor and Viewer do not). Other members get 403 on a change and see the maps as `(hidden)`; non-members get 403 | No |
| **Record and field ACLs** | Which rows and fields a caller may touch *inside* an open collection | No |

- Nothing is open by default. A closed collection answers 404, not 403.
- Collection access is checked first; record and field ACLs still apply on top. In a
  `--public-read` collection, a record carrying a read ACL stays hidden; owning a record does not
  open a closed collection.
- `--app-user` **replaces** the app-user set (`--app-user read` after `create,read` leaves only
  `read`). The other audience is left untouched. `--revoke-*` closes that audience again.
- Public app keys can only be granted `read`; the server refuses write access with 422.
- Server-side keys (`rest_api_key`, `master_key`) are not affected by either map.
- `--public-read` asks for confirmation on a terminal. Without one (CI, cron, a pipe) it refuses,
  exits 1 and writes nothing; pass `--yes` deliberately in scripts. A piped `y` is not accepted.
- `--app` and `--collection` take plain positive whole numbers (`42`); anything else is refused
  before a request is made.

## Configuration

| Setting | Meaning |
|---|---|
| `~/.mozia/config.json` | Server URL, token and the token's expiry. On Windows: `%USERPROFILE%\.mozia\config.json` |
| `MOZIA_CONFIG_DIR` | Use this directory instead of `~/.mozia` (give it a directory of its own: it is restricted to 0700) |
| `MOZIA_EMAIL`, `MOZIA_PASSWORD` | Credentials for `mozia login` when `--email` / `--password-stdin` are not given |
| `MOZIA_TIMEOUT_MS` | How long to wait for the server (default 30000) |
| `MOZIA_DEBUG` | Print the stack of an unexpected error (redacted) |

`mozia login` uses `--server` if given, otherwise the server already stored (from an earlier login
or `config set-server`), otherwise `http://localhost:8000`. The server and the token are stored
together, and only after the login succeeded. It never prompts without a terminal: give the email
with `--email` or `MOZIA_EMAIL` and the password with `--password-stdin` or `MOZIA_PASSWORD`.
`--password` still works but is visible to other processes and stays in shell history.

### Two-factor authentication

If the account has two-factor authentication turned on, Core answers the password with
`TWO_FACTOR_REQUIRED` and mozia asks for the second factor:

- **On a terminal:** a masked prompt for the 6-digit code from your authenticator app (what you
  type is shown as `*`). Press Enter at that prompt to use a recovery code instead, or pass
  `--recovery-code` to be asked for one directly.
- **Without a terminal (scripts, CI):** use `--password-stdin` and put the code on the second
  line of standard input; line 1 is the password. With `--recovery-code`, the second line is a
  recovery code:

  ```bash
  printf '%s\n%s\n' "$MOZIA_PASSWORD" "$CODE" | mozia login --email ci@example.com --password-stdin
  ```

Codes are never taken as command-line arguments (there is no `--code` option), so they do not
reach the process list or your shell history. They are never printed or logged: any echo of a code
or recovery code in a server message is redacted, `MOZIA_DEBUG` output included. A code is sent
only after the server asked for one; the first attempt carries the password alone, so a login with
two-factor authentication makes two requests (Core allows 5 a minute). A code that is not 6 digits
is refused before it is sent. A wrong or used code is refused by the server (`HTTP 422`, with the
field's reason), and nothing is stored: an earlier login stays as it was. A recovery code works
once.

### How the token is stored

The token is a Mozia Core dashboard token for your account with full dashboard access, so it
is treated like a password. Servers that implement token expiry return `expires_at` at login:
mozia stores it next to the token, prints it, shows it in `config show`, and warns before a
request made with a token past that time. On Mozia Core 1.0 the token **does not expire**.

- A request that Core answers with 401 (the token expired, was revoked, or was replaced by a
  newer login) prints `Your login expired or was revoked. Run: mozia login`; the token is never
  shown.

- `~/.mozia` is 0700 and `config.json` 0600. They are created with those modes, and every write
  goes to a new temp file in the same directory that is fsync-ed and renamed over the old one, so
  there is never a partial file or a backup copy holding a token.
- A config file or directory that other users can read is restricted on the next command, with a
  warning. If anyone else could have read it, run `mozia login` to replace the token.
- A symbolic link at `~/.mozia` or `config.json`, a file owned by another user, or a directory
  that cannot be secured is refused with exit code 4; nothing is read through it or written.
- The token is never printed: not by `login`, `config show`, error messages (anything that looks
  like a token is redacted) or `MOZIA_DEBUG` output.
- **Windows:** POSIX modes do not apply and mozia does not change ACLs. The file lives in your
  user profile, which only you and administrators can open by default; mozia says so when it
  stores a token. Keep the profile private, or point `MOZIA_CONFIG_DIR` at a folder only you can
  open.

### Logging out

`mozia logout` first asks the server to revoke the token (`DELETE /api/cli/token`), then removes it
from `config.json` (the server URL is kept), and says which happened:

- **Revoked:** the server no longer accepts the token.
- **Already invalid (401):** the token had expired or been revoked before; it is removed.
- **Not revoked:** the server cannot revoke CLI tokens (Mozia Core 1.0 answers 404/405: it has no
  endpoint for that), could not be reached, or refused. The token is still removed from this
  machine, and mozia says it was **not revoked on the server**: it stays valid until it expires or
  your next `mozia login` replaces every earlier CLI token of your account. If it may have leaked,
  run `mozia login` again.

Logout exits 0 in every case, since the local token is gone.

### Exit codes

| Code | Meaning |
|---|---|
| 0 | Done |
| 1 | Refused: by the server (any HTTP error, including 401, 422, 429, and 501/503 for features Core 1.0 does not provide), or locally for invalid input before anything was sent |
| 3 | The server could not be reached (refused, unknown host, TLS failure, timeout) |
| 4 | The token could not be stored or read safely (see above) |

Errors are one line: the server's message, then the HTTP status and Core's error code, for example
`Push delivery is not available in Mozia Core 1.0. No notification was queued. (HTTP 501, PUSH_UNAVAILABLE)`.

`--app`, `--collection` and `push send --users` take plain positive whole numbers (`42`), and
`--limit` / `--skip` plain whole numbers; anything else is refused before a request is made.

## Documentation

The Mozia documentation site is not published yet. For collection permissions, the reference is
in the Mozia Core repository:

- [Collection permissions](https://github.com/Mozia-Platform/mozia-core/blob/main/docs/COLLECTION_APP_USER_PERMISSIONS.md) — the model
- [Opening collections after the permissions migration](https://github.com/Mozia-Platform/mozia-core/blob/main/docs/operations/COLLECTION_PERMISSIONS_MIGRATION.md) — the operator runbook

Run `mozia --help` or `mozia <command> --help` for every option.

## License

Apache License 2.0 — see [LICENSE](LICENSE) and [NOTICE](NOTICE). Copyright © 2026 Mokhlas Hussein.

`mozia-cli@0.1.0` on npm was published with `"license": "MIT"` in its manifest while shipping
the Apache-2.0 LICENSE file; that published version is not relabelled. 0.2.0 and later are
Apache-2.0 in every place.
