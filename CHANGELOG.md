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

### Licence

- The package metadata now says **Apache-2.0** (`package.json`, the lockfile root and the README),
  matching the LICENSE file the repository has carried since its first commit, which is now the
  byte-identical standard Apache License 2.0 text. A `NOTICE` file is added and shipped, and
  `author`, `engines` (Node >= 20) and the shipped `files` are declared.
- `mozia-cli@0.1.0` on npm was published with `"license": "MIT"` in its manifest (and "MIT" in
  its README) while its tarball contained the Apache-2.0 LICENSE. That published version is not
  relabelled or altered by this release.

### Server requirement

Needs a server with the collection permission model (FIX-02B / FIX-02B.1), such as Mozia Core 1.0
(`v1.0.0-rc1`). On Core 1.0, `push send` is refused (501, push is not available) and
`functions deploy` is refused (Cloud Code is disabled); both exit 1 and change nothing.

### Tests

- `test/permissions-contract.test.js` asserts the exact method, path and body that
  `collections permissions` sends for every flag, and that refused ids, refused actions, a declined
  prompt and a missing terminal send nothing. The interactive answers run on a pseudo-terminal
  (`test/helpers/pty-run.py`, needs `python3`), because the command no longer prompts on a pipe.
