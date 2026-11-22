# Changelog

All notable changes to `mozia-cli` are documented here. Pre-1.0, a breaking change bumps the
**minor** version.

## [0.2.0] — unreleased

**Not published.** npm has `mozia-cli@0.1.0`, which does not include `collections permissions`.
This release must reach operators *before* they run the collection permissions migration: until
it does, the only way to open a collection is a hand-written `curl`, or this CLI built from source.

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
- `logout` says that Core 1.0 cannot revoke the token server-side.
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
`POST /api/cli/token` do not expire and cannot be revoked through the API on Core 1.0.

### Exit codes

0 done; 1 refused by the server or invalid input; 3 server unreachable; 4 credentials could not be
stored safely. Before this release every failure exited 1 (an unreachable server with a stack
trace).

### Tests

- `test/permissions-contract.test.js` asserts the exact method, path and body that
  `collections permissions` sends for every flag, and that refused ids, refused actions, a declined
  prompt and a missing terminal send nothing. The interactive answers run on a pseudo-terminal
  (`test/helpers/pty-run.py`, needs `python3`), because the command no longer prompts on a pipe.
