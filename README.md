# mozia-cli

Mozia Platform CLI for developer workflows.

## Installation

```bash
npm install -g mozia-cli
```

Or run with `npx`:

```bash
npx mozia-cli --help
```

## Commands

### Login

Authenticate with your Mozia server and store the token locally.

```bash
mozia login
mozia login --server https://api.mozia.io
mozia login --email user@example.com --password secret
```

Token is stored in `~/.mozia/config.json`.

### Apps

```bash
mozia apps list
mozia apps list --limit 10 --offset 0
```

### Collections

```bash
mozia collections create --app 1 --name posts
mozia collections create --app 1 --name posts --description "Blog posts"
```

### Records

```bash
mozia records query --app 1 --collection 1
mozia records query --app 1 --collection 1 --limit 20
mozia records query --app 1 --collection 1 --where '{"status":"published"}'
mozia records query --app 1 --collection 1 --cursor abc123
```

### Push

```bash
mozia push send --app 1 --title "Hello" --body "World"
mozia push send --app 1 --title "Hi" --body "There" --users 1,2,3
mozia push send --app 1 --title "News" --body "Update" --channels news,updates
```

## Configuration

- `MOZIA_CONFIG_DIR` — Override config directory (default: `~/.mozia`)
