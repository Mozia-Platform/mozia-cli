# mozia-cli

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

3. Create a collection:

```bash
mozia collections create --app 1 --name posts
```

## Commands

| Command | Description |
|---------|-------------|
| `mozia login` | Authenticate (stores token in ~/.mozia/config.json) |
| `mozia logout` | Clear stored credentials |
| `mozia config show` | Display current config |
| `mozia config set-server <url>` | Set server URL |
| `mozia apps list` | List apps |
| `mozia collections create` | Create a collection |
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
