# Changelog

## 0.7.0 (unreleased)

For **Mozia Core 1.7.0** advanced record authorization (**BETA**, opt-in).

### Added

- **`--config <file>` on `mozia collections create`, and a new `mozia collections update`.** A JSON
  config file is merged into the create/update request, carrying the keys Core already accepts but
  the CLI could not send before: `schema`, `access_policy`, `app_user_permissions` and
  `public_key_permissions`. This makes Core 1.7.0's opt-in, parent-derived `access_policy` (**BETA**)
  settable from the CLI — define the parent relation field in `schema.fields`, then reference it in
  `access_policy.parent.field` in the same file. `--name`/`--description` flags override the file, so
  a stray `name` in it cannot retarget the write; a malformed `access_policy` is refused `422` with
  the server's field error surfaced. `collections update` PUTs to the existing authorized admin route
  (`PUT /apps/{app}/collections/{collection}`) with positive-integer id validation; no new endpoint.

## 0.6.0 (unreleased)

For the upcoming **Mozia Core 1.6.0** OSS Functions Runtime (unreleased, **BETA**). M2/M3/M4 integration:

- `function create` / `function update` gain `--app-user-ids <list>` (M3): restrict `app_user`
  invocation to the listed app-user ids (empty = any app user of the app). Sent as `app_user_access`.
  `--allow-net` help now states it grants scoped Core record access via the in-process broker (no raw
  internet egress in 1.6.0).
- `function create` / `function update` gain `--execution-identity <caller|service>` and
  `--service-grants <records.read,records.write>`: caller-scoped (default) runs the Core broker as the
  invoker; service-scoped is an explicit, manage-authorized identity.
- `lifecycle-hook create` gains `--target-function <id>` (M4): invoke a function instead of a URL
  (after-events only). `--url` is now optional; pass exactly one of `--url` / `--target-function`.

## 0.5.x notes

For the upcoming **Mozia Core 1.6.0** OSS Functions Runtime (unreleased, **BETA**). Additive — the
legacy `functions` (Cloud Code) group and the existing `push`, `webhook`, `lifecycle-hook`, `auth`
and record commands are unchanged.

- **`mozia function`** — manage OSS Functions Runtime functions over the existing privileged
  dashboard login (no new HTTP client), requiring the `functions.read` / `functions.manage` /
  `functions.invoke` capabilities server-side: `list`, `create`, `show`, `update`, `delete`,
  `deploy`, `revisions`, `activate`, `deactivate`, `set-secret`, `delete-secret`, `invoke`,
  `invocations`, and `invocation`.
  - A function is addressed by **name**; the CLI resolves the name to the control plane's numeric id
    with one list lookup before each targeted request.
  - `create` / `update` carry `--description`, `--timeout-ms`, `--memory-mb`, `--max-concurrency`,
    `--invoke-auth server,dashboard,app_user`, `--allow-net`, `--allow-env NAME,NAME` and repeatable
    `--env KEY=VALUE`. `deploy --file <path.js> [--entrypoint main.js]` uploads the JS source as a
    new immutable revision and prints the returned revision number + digest.
  - Secrets are **write-only**: `set-secret <name> <SECRET> [--value | stdin | hidden prompt]` never
    echoes the value (registered for redaction before any request) and prints only the name and
    version; `delete-secret` removes one.
  - `invoke` runs synchronously by default (`--sync`, prints result + logs + status) or `--async`
    (prints the queued invocation id); input comes from `--input '<json>'` or `--input-file <path>`.
    `invocations` lists history; `invocation <name> <id>` shows status, logs, result and error.

> **The Functions Runtime ships as BETA.** Functions execute out-of-process in an isolated sandbox;
> activation and invocation are **fail-closed** unless a policy-approved hostile-code-safe isolation
> provider is available (otherwise `FUNCTIONS_ISOLATION_UNAVAILABLE` / `rejected`). Async delivery is
> at-least-once with no ordering or exactly-once guarantee.

## 0.5.0

For the upcoming **Mozia Core 1.5.0** (unreleased). Additive — existing `push`, `webhook`, `auth` and
record commands are unchanged.

- **`mozia lifecycle-hook`** — manage lifecycle hooks over the existing privileged dashboard login
  (no new HTTP client), requiring the `lifecycle_hooks.read` / `lifecycle_hooks.manage` capabilities
  server-side: `list`, `create`, `show`, `update`, `delete`, `activate`, `deactivate`,
  `rotate-secret`, `executions`, and `test`.
  - The signing secret is printed **exactly once** — at `create` and `rotate-secret` — and is never
    shown by `list` / `show`.
  - A hook carries an `event` (one of the eight lifecycle events), an optional `--collection` scope
    (omitted = all collections in the app), `--priority`, `--timeout`, `--transform-allowed`
    (before-only), and active state. `executions` lists paginated execution history; `test` sends a
    synthetic signed request and records an execution without writing a record.

> **Lifecycle Hooks qualify against Core 1.5.0 in CI at publish and ship as BETA.** An active
> before-hook is fail-closed (an unavailable or rejecting hook fails the write); after-delivery is
> at-least-once with no ordering or exactly-once guarantee.

## 0.4.0

For the upcoming **Mozia Core 1.4.0** (unreleased). Additive — existing `push`, `auth` and record
commands are unchanged.

- **`mozia webhook`** — manage webhook subscriptions over the existing privileged dashboard login
  (no new HTTP client), requiring the `webhooks.read` / `webhooks.manage` capabilities server-side:
  `list`, `inspect`, `create`, `update`, `enable`, `disable`, `rotate-secret`, `remove`, `test`, and
  `webhook deliveries` (`list`, `inspect`, `retry`). Flags: `--app`, `--id`, `--delivery`,
  `--event`, `--name`, `--url`, `--collection`, `--enabled`, `--yes`, `--limit`, `--skip`.
  - The 64-hex signing secret is printed **exactly once** — at `create` and `rotate-secret` — and is
    never shown by `list` / `inspect` (which carry only the non-sensitive `secret_version`).
  - Supported events are `record.created` / `record.updated` / `record.deleted` (the only emitted
    types in 1.4.0); `deliveries retry` only accepts a terminal, non-delivered delivery.

> **Webhooks qualify against Core 1.4.0 in CI at publish.** Delivery is at-least-once with no
> ordering or exactly-once guarantee.

## 0.3.0

- Push management: `mozia push providers configure fcm|apns` / `rotate` (credentials via file or STDIN), `validate`, `send --schedule-at`, and `push notifications` history/retry/cancel. Qualified against Core 1.3.0.

> **Push notifications ship as BETA / experimental.** Real-device APNs/FCM delivery has not been
> independently verified. `provider_accepted` is provider acceptance, not confirmed device delivery;
> duplicate delivery is possible and there is no exactly-once guarantee. Push is not production-stable
> in this release.


All notable changes to `mozia-cli` are documented here. Pre-1.0, a breaking change bumps the
**minor** version.

## [Unreleased]

_Requires Mozia Core 1.3.0. Not in the published 0.2.0._ Push management: the CLI is a privileged,
server-side admin tool, so it reuses the existing dashboard login, and Core authorises these
endpoints by the app's `update` permission (providers) and `push.send` permission (sending). An app
with no enabled, configured provider answers `501 PUSH_UNAVAILABLE` and the command exits 1.

### Added

- **`mozia push providers`** — manage per-app push providers: `list` and `inspect` (non-secret
  metadata only), `configure fcm` / `configure apns`, `rotate fcm` / `rotate apns`, `validate`,
  `enable`, `disable`, `remove`. Credentials are **never** accepted as a command-line argument: a
  provider secret (an FCM service-account JSON, or an APNs `.p8` key) is read only from
  `--credentials-file` / `--key-file` or from standard input (`--credentials-stdin` / `--key-stdin`),
  so it cannot leak through the process table or shell history. The server never returns credentials,
  and any secret the CLI handles is registered for redaction so a server error cannot echo it.
- **`mozia push send`** — send now or schedule a notification. Targeting is **explicit**: exactly one
  of `--installations`, `--app-users` (`--users` legacy), `--channels` or `--broadcast`; a missing,
  empty, combined or conflicting target is refused locally, before any request, so the CLI never
  implicitly broadcasts. Supports a `--data` JSON payload, `--idempotency-key`
  (`409 PUSH_IDEMPOTENCY_CONFLICT` is explained), and `--schedule-at` for a timezone-aware ISO-8601
  instant that is converted to an absolute UTC instant — a zoneless time is refused as ambiguous.
- **`mozia push notifications`** — `list` (history), `get` (detail with delivery status counts),
  `cancel`, and `retry` (eligible failed outcomes). A send is reported as accepted, not delivered:
  `provider_accepted` is provider acceptance, not confirmed device delivery.

### Changed

- The old single-purpose `push send` (which only ever hit `501 PUSH_UNAVAILABLE` on Core 1.0) is
  replaced by the explicit-targeting command above. The `PUSH_UNAVAILABLE` message is now per-app
  rather than Core-1.0-specific.

## [0.2.0] — 2026-11-27

0.1.0 has no `collections permissions`, so operators who run Mozia Core's collection permissions
migration need 0.2.0 (or a hand-written `curl`) to open their collections.

### Added

- **`mozia collections permissions`** — show or change which callers may reach a collection's
  records. With no flags it reports the current state, which the CLI could not show at all before.

  | Flag | Effect |
  |---|---|
  | `--app-user <actions>` | Set what signed-in app users may do (`create,read,update,delete`), replacing the current set |
  | `--public-read` | Let any holder of a public app key read the collection; confirms first |
  | `--revoke-app-user` / `--revoke-public` | Close the collection to that audience |
  | `-y, --yes` | Skip the `--public-read` confirmation, for scripts |

  Uses the existing authorized admin route with the dashboard token the CLI already holds — no new
  endpoint and no new authentication. Public keys cannot be granted write access: only `read` is
  ever sent, and the server refuses the rest.

- `collections list` shows both permission maps.
- `collections create` says that nothing can reach the new collection until it is opened.

- **Two-factor login** (CLI-TOKEN-CONTRACT-03). When Core answers `401 TWO_FACTOR_REQUIRED`,
  `mozia login` asks for the 6-digit code with a masked prompt (Enter switches to a recovery
  code; `--recovery-code` asks for one directly) and resends with `code` or `recovery_code`.
  Without a terminal, `--password-stdin` reads the password from line 1 and the code from line 2
  (a recovery code with `--recovery-code`). There is no command-line flag for codes. A code is
  only sent after the server asked for one, and one that is not 6 digits is refused locally.
- **Token expiry.** The `expires_at` Core returns at login is stored with the token (in the same
  0600 file, written the same way), printed at login, shown by `config show` (with
  `tokenExpired`), and kept or dropped together with the token by `config set-server`. A request
  made with a token past its expiry warns first.
- **Server-side logout.** `mozia logout` calls `DELETE /api/cli/token` before removing the token
  locally. If the server cannot revoke it (unreachable, or 404/405 from a server without the revoke endpoint) or refuses,
  the token is still removed locally and mozia says it was not revoked on the server.

- **One-time app keys** (Mozia Core 1.1.0 key provisioning).
  - `apps create` prints the keys Core issues with a new app (`initial_keys`) right after the app
    is created and before any template collection, so a later failure cannot lose them: label,
    type, public/secret, the value alone on a stdout line, and its fingerprint. Notes go to
    stderr: shown once / rotate if lost, the server-key warning, and — when stdout is not a
    terminal — that the values were written to stdout. New `--with-server-key` (off by default,
    sent only when given) adds a secret server key. Against Core 1.0.x, which issues no keys,
    it says how to create one and still exits 0. The `Next:` hints no longer suggest a
    `rest_api_key`; they point at the public client key for SDKs and at opening a collection.
    `Created app …` and `Slug:` are now printed before the keys and collections (they used to
    come after the collections), so the app id is on screen even if a collection fails.
  - `keys create --name <name>` (`-n`). The `Raw key:` line is unchanged; `Name:` and
    `Fingerprint:` are added when the server returns them, with the same stderr notes.
  - `keys list` shows `name`, `type`, `fingerprint` (`key_hint`), `status`, `created_at`,
    `expires_at` and `last_used_at`, instead of a `masked_key` column the server never sent.
    Fields an older server lacks show as `-`. A 403 (no key-management permission) says so and
    exits 1.

### Fixed

- Validation failures print their per-field reason. `Validation failed.` on its own told an
  operator nothing, and for a refused public write grant the field message is the whole of the
  information.
- `--app` and `--collection` must be canonical positive decimal integers, checked before anything
  is sent. They are interpolated into the request path, so a pasted value like `1/../../apps/9`
  would otherwise retarget the write at another app's collection after URL normalisation; `0x1`,
  `1e0`, `1.0`, `+1`, `01`, padded values and ids above 2^53 − 1 are refused too.
- `--public-read` without `--yes` and without a terminal exits 1 with a message and sends nothing.
  It used to sit at a prompt nobody could answer and end on an interrupt; a piped answer is not
  accepted as confirmation.
- An empty `--app-user ""` is rejected rather than silently ignored.
- Every other command also validates `--app` / `--collection` before sending anything:
  `records create -a '1/../../apps/9/collections/3'` was still sent to app 9. `--limit`, `--skip`
  and `push send --users` are validated too.
- `login` keeps the stored server when `--server` is not given (it used to reset it to
  `http://localhost:8000`), and stores the server only after the login succeeded. It accepts
  `--password-stdin` and `MOZIA_EMAIL` / `MOZIA_PASSWORD`, and never prompts without a terminal.
- An unreachable server prints one line naming the URL and exits 3; it used to end in an
  uncaught `TypeError: fetch failed` stack trace. Requests time out after 30 s
  (`MOZIA_TIMEOUT_MS`).
- Errors print Core's error code and HTTP status. `push send` and `functions deploy` explain
  Core 1.0's 501 `PUSH_UNAVAILABLE` / 503 `CLOUD_CODE_DISABLED`, and their `--help` says the
  feature is not available on Mozia Core 1.0.
- `functions deploy -p /absolute/path` works (it was joined onto the current directory).
- `keys create` gives a header hint that matches the key type.
- `records create --data` must be a JSON object; `--cursor-direction` must be `after` or `before`.
- A response without a JSON body, or an error with a null message, is reported instead of crashing.

### Security

- The token file is private and written safely: `~/.mozia` 0700, `config.json` 0600, both created
  with those modes; writes go to an `O_EXCL|O_NOFOLLOW` temp file that is fsync-ed and renamed, so
  there is no partial file and no backup copy. A file or directory that others can read is
  restricted with a warning; a symbolic link, another user's file or a directory that cannot be
  secured is refused (exit 4) and nothing is written. 0.2.0 before this change wrote the token
  0644 in a 0755 directory. Windows: the user-profile directory is used and a notice says ACLs are
  not changed.
- The token is never printed: `config show` shows only its length (it used to show the first 10
  characters), and error output is redacted.
- `config set-server` to a different server drops the stored token instead of sending it there.
- `logout` revokes the token on the server first, and says so when the server could not (a server
  without the revoke endpoint cannot).
- Two-factor codes and recovery codes never reach argv, output, logs or `MOZIA_DEBUG` output:
  they are read from a masked prompt or standard input only, and redaction covers them (each code
  this process handled, an echoed `"code"`/`"recovery_code"`/`"password"` JSON value, and
  Fortify's recovery-code shape), as it does tokens.
- A 401 on any command prints `Your login expired or was revoked. Run: mozia login`, never the
  token. A 429 prints `Try again in N seconds.` (or the time, for an HTTP-date `Retry-After`).
- `login` warns about `--password` on the command line and about plain `http://` to a
  non-loopback host.

### Licence

- The package metadata now says **Apache-2.0** (`package.json`, the lockfile root and the README),
  matching the LICENSE file the repository has carried since its first commit, which is now the
  byte-identical standard Apache License 2.0 text. A `NOTICE` file is added and shipped, and
  `author`, `engines` (Node >= 20) and the shipped `files` are declared.
- `mozia-cli@0.1.0` on npm was published with `"license": "MIT"` in its manifest (and "MIT" in
  its README) while its tarball contained the Apache-2.0 LICENSE. That published version is not
  relabelled or altered by this release.

### Packaging

- `npm pack` / `npm publish` refuse (prepack) to pack files that other users cannot read: npm
  copies file modes into the tarball, and a checkout made under umask 077 would otherwise ship
  0600 files that a root-owned global install leaves unreadable to everyone else. CI checks the
  tarball's modes, exact file list, licence field and LICENSE text.

### Server requirement

Needs a server with the collection permission model (FIX-02B / FIX-02B.1), such as Mozia Core
1.0.0. On Core 1.0, `push send` is refused (501 `PUSH_UNAVAILABLE`) and `functions deploy` is
refused (503 `CLOUD_CODE_DISABLED`); both exit 1 and change nothing. CLI tokens issued by
`POST /api/cli/token` do not expire and cannot be revoked through the API on Core 1.0. Two-factor
login, token expiry and server-side revocation need a Core that implements CLI-TOKEN-CONTRACT-03;
against Core 1.0 the CLI behaves as before (a password-only login, no expiry, logout local only,
and says so).

### Exit codes

0 done; 1 refused by the server or invalid input; 3 server unreachable; 4 credentials could not be
stored safely. Before this release every failure exited 1 (an unreachable server with a stack
trace).

### Tests

- `test/cli-auth-lifecycle.test.js` (stub Core): two-factor login on a pseudo-terminal (masked code
  prompt, recovery-code prompt), the two-line `--password-stdin` path, wrong code and wrong
  recovery code (nothing stored), codes absent from argv and every output, expiry storage and
  warnings, 401/429 messages, and logout revoke plus every fallback.
- `test/live/cli-2fa.live.test.mjs` (`npm run test:live:2fa`, against a disposable Core with
  contract 03): turns on 2FA for a throwaway account through Fortify, then proves a password-only
  login is refused, a TOTP computed from the secret is accepted, a recovery code works exactly
  once, and logout revokes the token on the server. A second throwaway account logs in before it
  has 2FA: its CLI token keeps working while 2FA is only enabled or a wrong confirmation code is
  sent, gets 401 once 2FA is confirmed (needs a Core that revokes CLI tokens on confirmation),
  and the next login needs a code.

- `test/permissions-contract.test.js` asserts the exact method, path and body that
  `collections permissions` sends for every flag, and that refused ids, refused actions, a declined
  prompt and a missing terminal send nothing. The interactive answers run on a pseudo-terminal
  (`test/helpers/pty-run.py`, needs `python3`), because the command no longer prompts on a pipe.
