import { randomUUID } from "node:crypto";
import type { ToolResult, ToolSpec } from "../types.ts";

type TodoStatus = "pending" | "in_progress" | "completed";

interface Todo {
  id?: string;
  content: string;
  status: TodoStatus;
}

interface TodoWriteArgs {
  todos: Array<{
    id?: string;
    content: string;
    status: TodoStatus;
  }>;
}

export const spec: ToolSpec = {
  type: "function",
  function: {
    name: "todo_write",
    description: "Create or update a checklist of todos.",
    parameters: {
      type: "object",
      properties: {
        todos: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "Optional todo ID" },
              content: { type: "string", description: "Todo content" },
              status: { type: "string", enum: ["pending", "in_progress", "completed"], description: "Todo status" },
            },
            required: ["content", "status"],
          },
          description: "Array of todos",
        },
      },
      required: ["todos"],
    },
  },
};

export function renderTodos(todos: Todo[]): string {
  const lines = todos.map((todo) => {
    const checkbox = todo.status === "pending" ? "[ ]" : todo.status === "in_progress" ? "[~]" : "[x]";
    return `${checkbox} ${todo.content}`;
  });
  return lines.join("\n");
}

export function run(
  args: Record<string, unknown>,
  ctx?: { emit?: (type: string, payload: unknown) => void },
): ToolResult {
  try {
    const todosInput = args.todos as unknown;

    if (!Array.isArray(todosInput)) {
      return { ok: false, output: "todos must be an array" };
    }

    if (todosInput.length === 0) {
      return { ok: false, output: "todos array cannot be empty" };
    }

    if (todosInput.length > 100) {
      return { ok: false, output: "todos array cannot exceed 100 items" };
    }

    const todos: Todo[] = [];
    let inProgressCount = 0;

    for (let i = 0; i < todosInput.length; i++) {
      const item = todosInput[i];

      if (typeof item !== "object" || item === null) {
        return { ok: false, output: `todos[${i}] must be an object` };
      }

      const content = (item as Record<string, unknown>).content;
      const status = (item as Record<string, unknown>).status as unknown;

      if (typeof content !== "string" || content.trim().length === 0) {
        return { ok: false, output: `todos[${i}].content must be a non-empty string` };
      }

      if (!["pending", "in_progress", "completed"].includes(String(status))) {
        return { ok: false, output: `todos[${i}].status must be pending, in_progress, or completed` };
      }

      if (status === "in_progress") {
        inProgressCount++;
      }

      if (inProgressCount > 1) {
        return { ok: false, output: "at most one todo can have status in_progress" };
      }

      const id = (item as Record<string, unknown>).id as unknown;
      const todoId = typeof id === "string" ? id : randomUUID();

      todos.push({
        id: todoId,
        content: content.trim(),
        status: status as TodoStatus,
      });
    }

    // Emit event if context provided
    if (ctx?.emit) {
      ctx.emit("todo.updated", { todos });
    }

    const rendered = renderTodos(todos);
    return { ok: true, output: rendered };
  } catch (err) {
    return { ok: false, output: err instanceof Error ? err.message : String(err) };
  }
}
