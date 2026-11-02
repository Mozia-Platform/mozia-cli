# Changelog

All notable changes to `@mozia/cli` are documented here. Pre-1.0, a breaking change bumps the
**minor** version.

## [0.2.0] — unreleased

**Not published.** This release must reach operators *before* they run the collection permissions
migration: until it does, the only way to open a collection is a hand-written `curl`.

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
- `--app` and `--collection` are validated as positive integers before anything is written. They
  are interpolated into the request path, so a pasted value like `1/../../apps/9` would otherwise
  retarget the write at another app's collection after URL normalisation.
- An empty `--app-user ""` is rejected rather than silently ignored.

### Server requirement

Needs a server with the collection permission model (FIX-02B / FIX-02B.1).
