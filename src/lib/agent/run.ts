import type Anthropic from "@anthropic-ai/sdk";
import { anthropic, MODEL, WREN_EFFORT } from "./client";
import { WREN_SYSTEM } from "./wren";
import { wrenTools } from "./registry";
import { buildSnapshot } from "./state";
import type { StreamEvent } from "./types";
import { env } from "@/lib/env";
import {
  appendHistory,
  getSetting,
  markCheckinsDelivered,
  recentHistory,
} from "@/lib/db/repo";

const MAX_ITERATIONS = 10;
const HISTORY_TURNS = 40;
const OUT_OF_ROUNDS =
  "I've gone round in circles on that one and run out of steps. Give me a smaller piece of it and I'll try again.";

export async function userName(): Promise<string> {
  return (
    (await getSetting("user_name")) ??
    env("WREN_USER_NAME") ??
    "you"
  );
}

/**
 * Trim a raw history slice into something the API will accept.
 *
 * Every tool_use must be answered in the very next turn, and every tool_result
 * must answer one; anything else is a 400. The window can cut through a pair,
 * and a request that died mid-loop leaves a tool_use nobody answered. That
 * orphan is only at the end until the user's next message lands, after which
 * it sits mid-history and would fail every request until it aged out. So pairs
 * are checked throughout, and a broken one is dropped whole.
 */
export function sanitize(messages: Anthropic.MessageParam[]): Anthropic.MessageParam[] {
  const toolUseIds = (m?: Anthropic.MessageParam): string[] =>
    m?.role === "assistant" && Array.isArray(m.content)
      ? m.content.flatMap((b) => (b.type === "tool_use" ? [b.id] : []))
      : [];
  const resultIds = (m?: Anthropic.MessageParam): string[] =>
    m?.role === "user" && Array.isArray(m.content)
      ? m.content.flatMap((b) => (b.type === "tool_result" ? [b.tool_use_id] : []))
      : [];
  const paired = (asked: string[], answered: string[]) =>
    asked.length === answered.length && asked.every((id) => answered.includes(id));

  const settled = messages.filter((m, i) => {
    const asked = toolUseIds(m);
    if (asked.length > 0) return paired(asked, resultIds(messages[i + 1]));
    const answered = resultIds(m);
    if (answered.length > 0) return paired(toolUseIds(messages[i - 1]), answered);
    return true;
  });

  // History has to open on something the user actually said.
  const start = settled.findIndex((m) => m.role === "user" && resultIds(m).length === 0);
  return start === -1 ? [] : settled.slice(start);
}

async function loadHistory(): Promise<Anthropic.MessageParam[]> {
  const rows = await recentHistory(HISTORY_TURNS);
  const parsed = rows.map((row) => ({
    role: row.role,
    content: JSON.parse(row.content),
  })) as Anthropic.MessageParam[];
  return sanitize(parsed);
}

/**
 * Streaming manual tool loop.
 *
 * A manual loop rather than the SDK tool runner because the UI needs per-call
 * events — "Getting the writing side of my brain on this" has to appear while
 * the sub-agent runs, and the runner doesn't surface tool boundaries.
 */
export async function* runWren(
  userText: string,
  options: { signal?: AbortSignal } = {},
): AsyncGenerator<StreamEvent> {
  const { signal } = options;
  const client = anthropic();
  const name = await userName();
  const snapshot = await buildSnapshot(name);
  const tools = wrenTools(snapshot.text);
  const byName = new Map(tools.map((t) => [t.def.name, t]));

  const history = await loadHistory();

  // Cache the conversation prefix as well as tools+persona. The last history
  // turn is stable until the next exchange lands, so the breakpoint holds.
  const last = history.at(-1);
  if (last && Array.isArray(last.content) && last.content.length > 0) {
    const block = last.content.at(-1);
    if (block && typeof block === "object" && "type" in block) {
      (block as { cache_control?: unknown }).cache_control = { type: "ephemeral" };
    }
  }

  // The snapshot rides on this turn only — it is never persisted, so replayed
  // history doesn't accumulate stale copies of the world.
  const messages: Anthropic.MessageParam[] = [
    ...history,
    {
      role: "user",
      content: [
        { type: "text", text: snapshot.text },
        { type: "text", text: userText },
      ],
    },
  ];

  await appendHistory({
    role: "user",
    content: [{ type: "text", text: userText }],
    text: userText,
  });

  let spoken = "";
  let closing: Anthropic.Message | null = null;

  try {
    for (let i = 0; i < MAX_ITERATIONS; i++) {
      // Checked between rounds as well as inside the stream, so a tab closed
      // during a slow tool call doesn't start another model call.
      if (signal?.aborted) return;

      const stream = client.messages.stream(
        {
          model: MODEL,
          max_tokens: 32000,
          system: [
            {
              type: "text",
              text: WREN_SYSTEM,
              cache_control: { type: "ephemeral" },
            },
          ],
          thinking: { type: "adaptive", display: "summarized" },
          output_config: { effort: WREN_EFFORT },
          tools: tools.map((t) => t.def),
          messages,
        },
        { signal },
      );

      for await (const event of stream) {
        if (event.type !== "content_block_delta") continue;
        if (event.delta.type === "text_delta") {
          spoken += event.delta.text;
          yield { type: "text", delta: event.delta.text };
        } else if (event.delta.type === "thinking_delta") {
          yield { type: "thinking", delta: event.delta.thinking };
        }
      }

      const message = await stream.finalMessage();

      if (message.stop_reason !== "tool_use") {
        closing = message;
        break;
      }

      messages.push({ role: "assistant", content: message.content });
      await appendHistory({
        role: "assistant",
        content: message.content,
        text: textOf(message),
      });

      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const block of message.content) {
        if (block.type !== "tool_use") continue;
        const impl = byName.get(block.name);
        const input = block.input as never;

        yield {
          type: "tool_start",
          id: block.id,
          name: block.name,
          label: impl ? impl.label(input) : `Running ${block.name}`,
        };

        if (!impl) {
          results.push({
            type: "tool_result",
            tool_use_id: block.id,
            is_error: true,
            content: `Unknown tool ${block.name}.`,
          });
          yield { type: "tool_end", id: block.id, ok: false };
          continue;
        }

        try {
          const output = await impl.run(input);
          results.push({
            type: "tool_result",
            tool_use_id: block.id,
            content: JSON.stringify(output),
          });
          yield { type: "tool_end", id: block.id, ok: true };
        } catch (error) {
          results.push({
            type: "tool_result",
            tool_use_id: block.id,
            is_error: true,
            content: error instanceof Error ? error.message : String(error),
          });
          yield { type: "tool_end", id: block.id, ok: false };
        }
      }

      messages.push({ role: "user", content: results });
      await appendHistory({ role: "user", content: results, text: "" });
    }

    if (closing) {
      await appendHistory({
        role: "assistant",
        content: closing.content,
        text: textOf(closing),
      });
    } else {
      // Out of rounds with no final answer. Say so, or the reply just stops.
      const text = `${spoken ? "\n\n" : ""}${OUT_OF_ROUNDS}`;
      spoken += text;
      yield { type: "text", delta: text };
      await appendHistory({ role: "assistant", content: [{ type: "text", text }], text });
    }

    await markCheckinsDelivered(snapshot.pendingCheckinIds);
    yield { type: "done", text: spoken };
  } catch (error) {
    // Walking away isn't a failure. Whatever was saved stays consistent:
    // sanitize() drops a tool_use that never got its result on the next load.
    if (signal?.aborted) return;
    yield {
      type: "error",
      message: error instanceof Error ? error.message : "Something went wrong upstream.",
    };
  }
}

function textOf(message: Anthropic.Message): string {
  return message.content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
}
