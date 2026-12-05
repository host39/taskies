// The conversation as the chat page shows it: messages, and one short line per tool call.

import type { Turn } from "@web/assistant/types";

export type Item =
  | { kind: "user"; text: string }
  | { kind: "assistant"; text: string }
  | { kind: "tool"; name: string; result: string; failed: boolean };

/** The turns as chat items; a tool call shows with the first line of its result. */
export function toItems(turns: Turn[]): Item[] {
  const results = new Map(
    turns
      .flatMap((turn) => (turn.role === "tools" ? turn.results : []))
      .map((item) => [item.id, item])
  );
  return turns.flatMap((turn): Item[] => {
    if (turn.role === "user") return [{ kind: "user", text: turn.text }];
    if (turn.role !== "assistant") return [];
    const text = turn.text.trim();
    const tools = turn.calls.map((call): Item => {
      const result = results.get(call.id);
      return {
        kind: "tool",
        name: call.name,
        result: result?.text.split("\n")[0]?.trim() ?? "",
        failed: result?.isError ?? false,
      };
    });
    return text ? [{ kind: "assistant", text }, ...tools] : tools;
  });
}

/** The text a task's "Ask AI" starts the chat with. */
export function askText(task: { id: string; title: string }): string {
  return `About the task "${task.title}" (id ${task.id}): `;
}
