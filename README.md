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

> **Availability.** On npm at **0.1.0**, matching this branch. Later work lives on the stabilization branch and is not published.

Mozia Platform CLI for developer workflows and CI/CD.

## Installation

```bash
npm install -g mozia-cli
```

Or run with `npx`:

```bash
npx mozia-cli --help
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

4. List collections for the app:

```bash
mozia collections list --app 1
```

5. Create a record:

```bash
mozia records create --app 1 --collection 1 --data '{"title":"Hello Mozia","body":"First post"}'
```

6. Create an app key for SDK access:

```bash
mozia keys create --app 1 --type rest_api_key
```

7. Query records with filtering and cursor-aware pagination:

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
| `mozia records create` | Create a record |
| `mozia records query` | Query records |
| `mozia push send` | Send push notification |

Run `mozia --help` or `mozia <command> --help` for full options.

## Configuration

- **Config file:** `~/.mozia/config.json`
- **Environment:** `MOZIA_CONFIG_DIR` — Override config directory

## Documentation

Full documentation: [Mozia Docs - CLI](https://mozia-platform.github.io/mozia-docs/cli/installation)

## License

MIT
