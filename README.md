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
| `mozia collections create` | Create a collection (`--name`, `--description`, `--config <file>` to also send schema / access_policy / permissions) |
| `mozia collections update` | Update a collection's config (`--name`, `--description`, `--config <file>` for schema / access_policy / permissions) |
| `mozia collections permissions` | Show or change a collection's access (see below) |
| `mozia records create` | Create a record from JSON (`--data`) |
| `mozia records query` | Query records (`--where`, `--order`, `--limit`, `--skip`, `--cursor`, `--include-total`) |
| `mozia push providers` | Configure push providers (FCM, APNs) and send notifications (see below). **Requires Mozia Core 1.3.0** |
| `mozia push send` | Send or schedule a push notification with explicit targeting (see below). **Requires Mozia Core 1.3.0** |
| `mozia push notifications` | Inspect, cancel and retry notifications (see below). **Requires Mozia Core 1.3.0** |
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

## Collection config (`--config`, requires Mozia Core 1.7.0)

`collections create` and `collections update` take `--config <file>`, a JSON object merged into the
request. It carries the keys Core accepts but the flags cannot express: `schema`, `access_policy`
(Core 1.7.0+, **BETA** parent-derived authorization), `app_user_permissions` and
`public_key_permissions`. `--name` and `--description` override the file, so a stray `name` in it
cannot retarget the write; a malformed `access_policy` is refused `422` with the server's field error.

```bash
# config.json carries the schema plus an opt-in access_policy
mozia collections create --app 12 --name comments --config config.json
mozia collections update --app 12 --collection 7 --config config.json
```

## Push (requires Mozia Core 1.3.0)

Push management is an **administrative** feature: it uses the same dashboard login every other
command uses, and Core authorises it by the app's `update` permission (providers) and `push.send`
permission (sending). These commands need **Mozia Core 1.3.0**; an app with no enabled, configured
provider answers `501 PUSH_UNAVAILABLE` and the command exits 1. _Not yet in the published 0.2.0._

### Provider configuration

Credentials are **never** taken as a command-line argument — they would leak through the process
table and shell history. A provider's secret comes from a file or from standard input only, and the
server never returns it; responses and `providers list` / `inspect` show non-secret metadata only.

| Command | What it does |
|---|---|
| `mozia push providers list --app <id>` | List configured providers (id, provider, environment, enabled, configured, version) |
| `mozia push providers inspect --app <id> --id <config>` | Show one configuration's non-secret metadata |
| `mozia push providers configure fcm --app <id> [--project-id <id>] [--environment <env>] [--enabled <bool>] (--credentials-file <path> \| --credentials-stdin)` | Configure FCM. Credentials are a Google service-account JSON (with `client_email` and `private_key`); `project_id` is read from the JSON unless `--project-id` is given |
| `mozia push providers configure apns --app <id> --team-id <id> --key-id <id> --bundle-id <id> [--environment <env>] [--enabled <bool>] (--key-file <path> \| --key-stdin)` | Configure APNs. The `.p8` signing key comes from `--key-file` or STDIN |
| `mozia push providers rotate fcm\|apns ...` | Re-send new credentials (same inputs as `configure`); the server versions each write |
| `mozia push providers validate --app <id> --id <config>` | Validate a configuration against the provider (exit 1 if invalid) |
| `mozia push providers enable\|disable --app <id> --id <config>` | Turn a configuration on or off |
| `mozia push providers remove --app <id> --id <config>` | Delete a configuration |

```bash
# FCM, credentials from a service-account file:
mozia push providers configure fcm --app 12 --credentials-file ./service-account.json

# APNs, the .p8 piped in so it never touches the process table:
cat AuthKey_ABC123.p8 | mozia push providers configure apns \
  --app 12 --team-id TEAM123 --key-id ABC123 --bundle-id com.example.app --key-stdin
```

### Send and schedule

Targeting is **explicit**: choose exactly one of `--installations`, `--app-users`, `--channels`,
or `--broadcast`. A missing, empty, combined or conflicting target is refused **locally**, before
any request — the CLI never implicitly sends to everyone.

| Flag | Effect |
|---|---|
| `--app <id>` `--title <t>` `--body <b>` | Required |
| `--data <json>` | A custom JSON object payload |
| `--installations <ids>` | Comma-separated installation IDs |
| `--app-users <ids>` (`--users` legacy) | Comma-separated app-user IDs |
| `--channels <names>` | Comma-separated channel names |
| `--broadcast` | Every registered installation; must be explicit |
| `--idempotency-key <key>` | A repeat with the same key is not re-sent (`409 PUSH_IDEMPOTENCY_CONFLICT`) |
| `--schedule-at <iso8601>` | Schedule for a **timezone-aware** instant (e.g. `2026-12-25T09:00:00+02:00` or a trailing `Z`). A time with no zone is ambiguous and is refused; the value is sent as an absolute UTC instant |

```bash
mozia push send --app 12 --title "Sale" --body "50% off" --channels news,promos
mozia push send --app 12 --title "Launch" --body "Live now" --broadcast \
  --schedule-at 2026-12-25T09:00:00+02:00 --idempotency-key launch-2026
```

A send is **accepted**, not confirmed as delivered: `provider_accepted` means the provider took the
message, not that a device received it. Use the notification commands to track outcomes.

### Notifications

| Command | What it does |
|---|---|
| `mozia push notifications list --app <id> [--limit --skip]` | Notification history |
| `mozia push notifications get --app <id> --id <id>` | One notification, including its delivery status counts |
| `mozia push notifications cancel --app <id> --id <id>` | Cancel a scheduled or in-flight notification (an already-sent one may not be cancellable) |
| `mozia push notifications retry --app <id> --id <id>` | Retry the eligible failed outcomes |

Delivery statuses: `scheduled`, `queued`, `processing`, `provider_accepted`, `retry_pending`,
`outcome_unknown`, `failed`, `cancelled`.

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
`Push is unavailable for this app. (HTTP 501, PUSH_UNAVAILABLE)`.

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
| Push management | **Mozia Core 1.3.0** for `push providers`, `push send` and `push notifications`. On an app with no enabled, configured provider Core answers `501 PUSH_UNAVAILABLE` and the command exits 1 |
| Not provided by Mozia Core | Cloud Code: `functions deploy` exits 1 with the server's reason (`503 CLOUD_CODE_DISABLED`) |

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
