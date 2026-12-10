/**
 * A command-line todo list backed by a single pocket-db file.
 *
 * Shows the everyday CRUD path: implicit collection creation, inserts,
 * queries with operators, sorting, updates by id and deletes.
 *
 * Usage (from the repository root, after `npm run build`):
 *
 *   npx tsx examples/todo-cli.ts add "Write the release notes" --tag docs
 *   npx tsx examples/todo-cli.ts list
 *   npx tsx examples/todo-cli.ts list --tag docs
 *   npx tsx examples/todo-cli.ts done <id>
 *   npx tsx examples/todo-cli.ts clear-done
 *
 * Data is kept in `todo.pdb` in the current directory.
 */
import { pocketDb } from "@axfab/pocket-db";

/**
 * Shape of a stored todo item (`_id` is added by pocket-db). A `type` alias
 * rather than an `interface`, so it is assignable to the plain-object
 * document type that `insertOne` accepts.
 */
type Todo = {
  title: string;
  tags: string[];
  done: boolean;
  createdAt: number;
};

/**
 * Returns the value that follows `--name` in the argument list, if any.
 * @param args Command-line arguments after the command name.
 * @param name Option name, without the leading dashes.
 */
function option(args: string[], name: string): string | undefined {
  const position = args.indexOf(`--${name}`);
  return position >= 0 ? args[position + 1] : undefined;
}

const [command, ...args] = process.argv.slice(2);
const db = pocketDb("./todo.pdb");
const todos = db.collection("todos");

// Multikey index: one entry per element of `tags`, so `{ tags: "docs" }` is an index lookup.
if (!todos.existsIndex("tags")) {
  todos.createIndex("tags", { type: "string" });
}

try {
  switch (command) {
    case "add": {
      const tag = option(args, "tag");
      const todo: Todo = { title: args[0], tags: tag ? [tag] : [], done: false, createdAt: Date.now() };
      const { insertedId } = todos.insertOne(todo);
      console.log(`Added ${insertedId}`);
      break;
    }
    case "list": {
      const tag = option(args, "tag");
      const query = tag ? { tags: tag } : {};
      // Open items first, then oldest first.
      for (const todo of todos.find(query).sort({ done: 1, createdAt: 1 }).toArray()) {
        console.log(`${todo.done ? "[x]" : "[ ]"} ${todo._id}  ${todo.title}`);
      }
      break;
    }
    case "done": {
      const { matchedCount } = todos.updateOne(args[0], { $set: { done: true } });
      console.log(matchedCount ? "Marked as done" : "No such item");
      break;
    }
    case "clear-done": {
      const { deletedCount } = todos.deleteMany({ done: true });
      console.log(`Removed ${deletedCount} item(s)`);
      break;
    }
    default:
      console.log("Commands: add <title> [--tag t] | list [--tag t] | done <id> | clear-done");
  }
} finally {
  // Always release the file lock, even when a command throws.
  db.close();
}
