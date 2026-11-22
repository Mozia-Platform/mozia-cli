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

1. Log in to your Mozia server:

```bash
mozia login
```

2. List your apps:

```bash
mozia apps list
```

3. Create an app from a template:

```bash
mozia apps create --name "My Blog" --template blog
```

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

7. Create an app key for SDK access:

```bash
mozia keys create --app 1 --type rest_api_key
```

8. Query records with filtering and cursor-aware pagination:

```bash
mozia records query --app 1 --collection 1 --limit 10 --skip 0 --order=-createdAt --include-total=false
```

## Commands

| Command | Description |
|---------|-------------|
| `mozia login` | Authenticate (stores token in ~/.mozia/config.json) |
| `mozia logout` | Clear stored credentials |
| `mozia config show` | Display current config |
| `mozia config set-server <url>` | Set server URL |
| `mozia apps list` | List apps |
| `mozia apps create` | Create an app, optionally with a template |
| `mozia keys create` | Create an app key |
| `mozia keys list` | List app keys |
| `mozia collections list` | List collections for an app |
| `mozia collections create` | Create a collection |
| `mozia collections permissions` | Show or change which callers may reach a collection's records |
| `mozia records create` | Create a record |
| `mozia records query` | Query records |
| `mozia push send` | Send a push notification — **not available on Mozia Core 1.0**: the server answers 501 and queues nothing |
| `mozia functions deploy` | Deploy Cloud Code functions — **not available on Mozia Core 1.0**: Cloud Code is disabled and nothing is stored |

Run `mozia --help` or `mozia <command> --help` for full options.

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

- **Config file:** `~/.mozia/config.json`
- **Environment:** `MOZIA_CONFIG_DIR` — Override config directory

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
