<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/mozia-wordmark-panel.png">
    <img src=".github/assets/mozia-wordmark.png" alt="Mozia" width="320">
  </picture>
</p>

<h1 align="center">Mozia CLI</h1>

<p align="center">
  The command-line tool for <a href="https://github.com/Mozia-Platform/mozia-core">Mozia Core</a>:
  apps, keys, collections and records from a terminal or a CI job.
</p>

<p align="center"><strong>Your Backend. Your Database. Your Hosting.</strong></p>

<p align="center">
  <a href="https://www.npmjs.com/package/mozia-cli"><img src="https://img.shields.io/npm/v/mozia-cli?color=0157FB" alt="npm version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-0157FB" alt="License: Apache-2.0"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D20-051A47" alt="Node.js 20 or later">
</p>

> [!NOTE]
> This README describes **0.2.0**. The older 0.1.0 predates one-time app keys and has no `keys`
> or `collections permissions` commands; check `mozia --version` if a command is missing.

## Contents

- [Install](#install)
- [Quick start](#quick-start)
- [Commands](#commands)
- [App keys](#app-keys)
- [Collection permissions](#collection-permissions)
- [Signing in](#signing-in)
- [Configuration](#configuration)
- [Errors and exit codes](#errors-and-exit-codes)
- [Compatibility](#compatibility)
- [Development](#development)
- [License](#license)

## Install

```bash
npm install -g mozia-cli@0.2.0
mozia --version   # 0.2.0
```

Or run it without installing: `npx mozia-cli@0.2.0 --help`.

From source:

```bash
npm ci && npm run build && npm pack
npm install -g ./mozia-cli-0.2.0.tgz
```

## Quick start

**1. Sign in** to your Mozia Core server with a dashboard account. On a terminal, mozia prompts for
the email and password:

```bash
mozia login --server https://mozia.example.com
```

**2. Create an app.** The server issues its public client key with it, and mozia prints the value
once:

```bash
mozia apps create --name "My Blog" --template blog
```

```text
Created app "My Blog" (id: 12)
Slug: my-blog

Public key: Default client key (client_key)
mz_client_<value>
Fingerprint: mz_client_…4f2a
```

Store the key now; it is never shown again. Add `--with-server-key` to also receive a secret server
key, for backends only.

**3. Open a collection.** Nothing can be read or written until you do:

```bash
mozia collections list --app 12
mozia collections permissions --app 12 --collection 1 --app-user create,read
```

**4. Work with records:**

```bash
mozia records create --app 12 --collection 1 --data '{"title":"Hello Mozia"}'
mozia records query  --app 12 --collection 1 --limit 10 --order=-createdAt
```

## Commands

| Command | What it does |
|---|---|
| `mozia login` | Sign in and store a token (`--server`, `--email`, `--password-stdin`, `--recovery-code`) |
| `mozia logout` | Revoke the token on the server, then remove it from this machine |
| `mozia config show` | Show the server URL and token expiry (never the token) |
| `mozia config set-server <url>` | Change the server; a token for another server is removed |
| `mozia apps list` | List your apps (`--limit`, `--skip`) |
| `mozia apps create` | Create an app (`--name`, `--description`, `--template`, `--with-server-key`) |
| `mozia keys list` | List an app's keys: name, type, fingerprint, status, dates (`--include-revoked`) |
| `mozia keys create` | Create a key, shown once (`--type`, `--name`, `--expires-at`, `--scope`) |
| `mozia collections list` | List collections and who may reach them |
| `mozia collections create` | Create a collection (`--name`, `--description`) |
| `mozia collections permissions` | Show or change a collection's access (see below) |
| `mozia records create` | Create a record from JSON (`--data`) |
| `mozia records query` | Query records (`--where`, `--order`, `--limit`, `--skip`, `--cursor`, `--include-total`) |
| `mozia push send` | Kept for servers that provide push. Mozia Core answers `501 PUSH_UNAVAILABLE` |
| `mozia functions deploy` | Kept for servers that provide Cloud Code. Mozia Core answers `503 CLOUD_CODE_DISABLED` |

Templates for `apps create`: `blank` (default), `blog`, `chat`, `ecommerce`, `social`. Run
`mozia <command> --help` for every option.

## App keys

The server keeps only a hash of each key, so **a value is shown once**, when the key is created.

- **Public client key** (`client_key`): the `appKey` for the JavaScript and React Native SDKs. It is
  meant to ship in apps and browsers.
- **Server key** (`rest_api_key`): secret. Use it only on servers; never put it in a browser or
  mobile app.

How mozia handles them:
- `apps create` prints the issued keys before it creates any template collection, so a later
  failure cannot lose them.
- Values go to **stdout**, one per line. Notes go to **stderr**, including a reminder when stdout
  is not a terminal, so `mozia apps create … > keys.txt` captures only what you need.
- `keys create` prints `Raw key: <value>`, plus `Name:` and `Fingerprint:`.
- `keys list` never shows values: a **fingerprint** (`mz_rest_…9c1e`) tells keys apart. Listing
  needs the key-management permission on the app (otherwise `403`).
- Values never reach stderr, error messages, logs or the config file.

A lost key cannot be recovered: rotate it in the Dashboard. This CLI has no rotate command.

## Collection permissions

`mozia collections permissions` sets who may reach a collection's records. Run it with no flags to
see the current state.

| Flag | Effect |
|---|---|
| `--app-user <actions>` | Signed-in app users may do these (`create,read,update,delete`); **replaces** the current set |
| `--public-read` | Anyone holding a public app key may read; asks for confirmation |
| `--revoke-app-user`, `--revoke-public` | Close the collection to that audience |
| `-y, --yes` | Confirm `--public-read` in scripts (a piped `y` is not accepted) |

- Collections are closed by default; a closed collection answers `404`.
- Public keys can only be granted `read`. Server keys are not affected by these settings.
- Record- and field-level ACLs still apply inside an open collection.
- Changing access needs a dashboard login that may change the app: the owner, a super admin, or a
  member whose role has `app.update`.

The model and the upgrade runbook are in the Core repository:
[collection permissions](https://github.com/Mozia-Platform/mozia-core/blob/main/docs/COLLECTION_APP_USER_PERMISSIONS.md)
and
[opening collections after the migration](https://github.com/Mozia-Platform/mozia-core/blob/main/docs/operations/COLLECTION_PERMISSIONS_MIGRATION.md).

## Signing in

`mozia login` stores a **dashboard token** for your account. Treat it like a password.

**In CI and scripts** nothing is prompted. Pass the password on standard input:

```bash
printf '%s\n' "$MOZIA_PASSWORD" | mozia login --server https://mozia.example.com --email ci@example.com --password-stdin
```

`--password` also works, but it is visible to other processes and stays in shell history.

**Two-factor authentication.** On a terminal, mozia asks for the 6-digit code (masked); press
Enter to use a recovery code instead, or pass `--recovery-code`. In scripts, put the code on the
second line of standard input:

```bash
printf '%s\n%s\n' "$MOZIA_PASSWORD" "$CODE" | mozia login --email ci@example.com --password-stdin
```

Codes are never command-line arguments, never printed, and sent only when the server asks.

**Token storage.**
- The token lives in `~/.mozia/config.json` (`%USERPROFILE%\.mozia\config.json` on Windows), with
  the server URL and the token's expiry.
- On macOS and Linux the directory is `0700` and the file `0600`. Every write is an atomic
  replace, so no partial file or backup copy ever holds a token.
- mozia restricts a readable config file on the next command, with a warning.
- It refuses symbolic links, files owned by another user, and directories it cannot secure
  (exit code 4).
- On Windows, the file stays in your user profile; mozia doesn't change ACLs.

**Expiry and logout.** Mozia Core issues CLI tokens with an expiry (30 days by default), which
mozia prints at login and shows in `config show`. A `401` prints `Your login expired or was
revoked. Run: mozia login`.

`mozia logout` asks the server to revoke the token, then removes it locally, and says which
happened. If the server cannot be reached, the token is still removed from this machine, and
mozia says it was **not** revoked on the server.

## Configuration

| Setting | Meaning |
|---|---|
| `--server` / `mozia config set-server` | Server URL. Default: the stored server, otherwise `http://localhost:8000` |
| `MOZIA_CONFIG_DIR` | Use this directory instead of `~/.mozia` (it is restricted to `0700`) |
| `MOZIA_EMAIL`, `MOZIA_PASSWORD` | Credentials for `mozia login` without a terminal |
| `MOZIA_TIMEOUT_MS` | Request timeout (default `30000`) |
| `MOZIA_DEBUG` | Print the (redacted) stack of an unexpected error |

## Errors and exit codes

Errors are one line: the server's message, the HTTP status and Core's error code, for example
`Push delivery is not available in Mozia Core 1.0. No notification was queued. (HTTP 501, PUSH_UNAVAILABLE)`.

| Code | Meaning |
|---|---|
| `0` | Done |
| `1` | Refused by the server (any HTTP error), or invalid input refused before anything was sent |
| `3` | The server could not be reached (connection refused, unknown host, TLS failure, timeout) |
| `4` | The token could not be stored or read safely |

Ids (`--app`, `--collection`) must be positive whole numbers, and `--limit`/`--skip` whole
numbers; anything else is refused locally.

## Compatibility

| | |
|---|---|
| Node.js | 20 or later. CI runs Node 20, 22 and 24 on Linux, and Node 22 on Windows |
| Mozia Core | **1.1.0** for one-time app keys and key fingerprints. Against 1.0.x, `apps create` returns no keys (mozia says so and suggests `mozia keys create`) and `keys list` shows `-` for fields that server does not send |
| Minimum compatible Core | **1.1.2** (qualified against 1.2.0). mozia-cli 0.2.0 needs no change for Core 1.2.0: it prints the server's JSON as it arrives, including a write receipt (`readable: false`, no `data`) |
| Not provided by Mozia Core | Push delivery and Cloud Code: `push send` and `functions deploy` exit 1 with the server's reason |

> **Protected-write receipts.** When you create or update a record your account may write but not read
> back, Mozia Core returns a *write receipt* — the record's `id` and timestamps with `readable: false`
> and no `data`. `mozia records create`/`update` 0.2.0 prints this receipt JSON as-is without an
> explanatory note, and its types assume `data` is always present. This is cosmetic: no data is lost
> and the command does not fail. Read `readable: false` as "created, but this account cannot read it
> back." A later CLI release adds a friendly message.

## Development

```bash
npm ci
npm run typecheck
npm test            # builds, then runs the unit and contract suites
```

Live suites run against a disposable Mozia Core server (`npm run test:live`); they need one set up
for the purpose.

Report security issues as described in Mozia Core's
[SECURITY.md](https://github.com/Mozia-Platform/mozia-core/blob/main/SECURITY.md), not in public
issues.

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Copyright © 2026 Mokhlas Hussein.

`mozia-cli@0.1.0` was published with `"license": "MIT"` in its npm metadata while shipping the
Apache-2.0 LICENSE file. That published version is left as it is; 0.2.0 and later are Apache-2.0
everywhere.

Maintained by Mokhlas Hussein ([@iMokhles](https://github.com/iMokhles)) ·
[contact@imokhles.com](mailto:contact@imokhles.com)
