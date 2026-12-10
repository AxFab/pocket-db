# Examples

Small, runnable programs that use pocket-db the way a local tool would. Each
file is self-contained and documented at the top.

| Example | What it shows |
|---|---|
| [todo-cli.ts](todo-cli.ts) | A command-line todo list: CRUD, a multikey index on tags, sorting |
| [fetch-cache.ts](fetch-cache.ts) | A persistent HTTP cache with a TTL: unique index as a lookup key, range query on a number index, `replaceOne`, `compact()` |
| [json-api.ts](json-api.ts) | A local JSON API on `node:http`: filters from the query string, keyset pagination on `_id`, clean shutdown |

Run them from the repository root after a build, so that
`import "@axfab/pocket-db"` resolves to the local package:

```bash
npm install
npm run build
npx tsx examples/todo-cli.ts add "Try pocket-db" --tag demo
npx tsx examples/todo-cli.ts list
```

In your own project, `npm install @axfab/pocket-db` and copy the file: the
imports are the same. The `.pdb` files the examples create are written to the
current directory.
