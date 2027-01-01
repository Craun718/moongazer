import { describe, expect, it, vi } from "vitest";
import { Type } from "@sinclair/typebox";
import { createAgent } from "./agent";
import type { Agent } from "./agent";
import { defineTool } from "./tool";
import type { ChatTransport, TransportEvent } from "./transport";
import type { AgentEvent, AgentHooks, AgentMessage, AgentTool, ToolSource } from "./types";

/** A transport that replays scripted rounds and captures the context it saw. */
function scriptedTransport(rounds: TransportEvent[][], captured?: string[][]): ChatTransport {
  let i = 0;
  return {
    async *stream({ messages, signal }) {
      captured?.push(messages.map((m) => m.role));
      const events = rounds[i++] ?? [];
      for (const ev of events) {
        if (signal.aborted) break;
        yield ev;
      }
    },
  };
}

/** Run an agent to completion, collecting all emitted events. */
function runToCompletion(agent: Agent, messages: AgentMessage[]): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  let resolve!: () => void;
  const done = new Promise<void>((r) => {
    resolve = r;
  });
  const handle = agent.run({ messages });
  handle.subscribe((ev) => {
    events.push(ev);
    if (ev.type === "done" || ev.type === "error" || ev.type === "abort" || ev.type === "stopped")
      resolve();
  });
  return done.then(() => events);
}

/** Run with hooks and resolve only after onRunEnd has completed. */
function runWithHooks(
  agent: Agent,
  messages: AgentMessage[],
  hooks: AgentHooks,
): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  let resolve!: () => void;
  const done = new Promise<void>((r) => {
    resolve = r;
  });
  const handle = agent.run({
    messages,
    hooks: {
      ...hooks,
      onRunEnd: async (ctx) => {
        await hooks.onRunEnd?.(ctx);
        resolve();
      },
    },
  });
  handle.subscribe((ev) => {
    events.push(ev);
  });
  return done.then(() => events);
}

/** A controllable ToolSource for tests: swap its tool set and signal invalidation. */
function makeSource(initial: AgentTool[]) {
  let current = initial;
  let calls = 0;
  const listeners = new Set<() => void>();
  const source: ToolSource = {
    list: async () => {
      calls += 1;
      return current;
    },
    onInvalidated: (cb) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    close: () => {},
  };
  return {
    source,
    setTools: (t: AgentTool[]) => {
      current = t;
    },
    invalidate: () => {
      for (const l of listeners) l();
    },
    listCalls: () => calls,
  };
}

describe("createAgent", () => {
  it("runs a tool round then a final answer", async () => {
    const captured: string[][] = [];
    const transport = scriptedTransport(
      [
        [
          { type: "content", delta: "查一下。" },
          {
            type: "tool_calls",
            calls: [{ id: "c1", name: "get_current_time", arguments: "{}" }],
          },
        ],
        [{ type: "content", delta: "现在是 11:37。" }],
      ],
      captured,
    );
    const agent = createAgent({
      transport,
      tools: [
        {
          name: "get_current_time",
          description: "time",
          parameters: Type.Object({}),
          execute: () => "11:37",
        },
      ],
    });

    const events = await runToCompletion(agent, [{ role: "user", content: "几点了" }]);

    expect(events.map((e) => e.type)).toEqual([
      "assistant_start",
      "content",
      "tool_calls",
      "tool_result",
      "assistant_start",
      "content",
      "done",
    ]);
    const text = events
      .filter((e): e is Extract<AgentEvent, { type: "content" }> => e.type === "content")
      .map((e) => e.delta)
      .join("");
    expect(text).toBe("查一下。现在是 11:37。");
    // Round 2 context includes the prior assistant turn and tool result.
    expect(captured).toEqual([["user"], ["user", "assistant", "tool"]]);
  });

  it("stops at maxSteps", async () => {
    const loop: TransportEvent[] = [
      { type: "tool_calls", calls: [{ id: "x", name: "f", arguments: "{}" }] },
    ];
    const transport = scriptedTransport([loop, loop, loop, loop]);
    const agent = createAgent({
      transport,
      tools: [{ name: "f", description: "", parameters: Type.Object({}), execute: () => "r" }],
      maxSteps: 2,
    });

    const events = await runToCompletion(agent, [{ role: "user", content: "go" }]);

    expect(events.filter((e) => e.type === "done")).toHaveLength(1);
    expect(events.filter((e) => e.type === "assistant_start")).toHaveLength(2);
  });

  it("aborts keeping the partial content received so far", async () => {
    const transport: ChatTransport = {
      async *stream() {
        yield { type: "content", delta: "x" };
        yield { type: "content", delta: "y" };
        yield { type: "content", delta: "z" };
      },
    };
    const agent = createAgent({ transport, tools: [] });

    const events: AgentEvent[] = [];
    let resolve!: () => void;
    const done = new Promise<void>((r) => {
      resolve = r;
    });
    const handle = agent.run({ messages: [{ role: "user", content: "q" }] });
    handle.subscribe((ev) => {
      events.push(ev);
      if (ev.type === "content" && ev.delta === "x") handle.stop();
      if (ev.type === "abort" || ev.type === "done") resolve();
    });
    await done;

    const deltas = events.filter(
      (e): e is Extract<AgentEvent, { type: "content" }> => e.type === "content",
    );
    expect(deltas.map((e) => e.delta)).toEqual(["x"]);
    expect(events.at(-1)).toMatchObject({ type: "abort" });
  });

  it("decodes the model's tool-call JSON before invoking execute", async () => {
    let received: unknown = undefined;
    const transport = scriptedTransport([
      [
        {
          type: "tool_calls",
          calls: [{ id: "c1", name: "weather", arguments: '{"city":"Paris"}' }],
        },
      ],
      [{ type: "content", delta: "done" }],
    ]);
    const agent = createAgent({
      transport,
      tools: [
        {
          name: "weather",
          description: "weather",
          parameters: Type.Object({ city: Type.String() }),
          execute: (args) => {
            received = args;
            return "sunny";
          },
        },
      ],
    });

    const events = await runToCompletion(agent, [{ role: "user", content: "paris weather" }]);

    expect(received).toEqual({ city: "Paris" });
    const result = events.find(
      (e): e is Extract<AgentEvent, { type: "tool_result" }> => e.type === "tool_result",
    );
    expect(result?.result).toBe("sunny");
  });

  it("applies schema defaults during decode", async () => {
    let received: unknown = undefined;
    const transport = scriptedTransport([
      [
        {
          type: "tool_calls",
          calls: [{ id: "c1", name: "inc", arguments: "{}" }],
        },
      ],
      [{ type: "content", delta: "ok" }],
    ]);
    const agent = createAgent({
      transport,
      tools: [
        {
          name: "inc",
          description: "increment",
          parameters: Type.Object({ n: Type.Number({ default: 5 }) }),
          execute: (args) => {
            received = args;
            return "ok";
          },
        },
      ],
    });

    await runToCompletion(agent, [{ role: "user", content: "go" }]);

    expect(received).toEqual({ n: 5 });
  });

  it("handles an unknown tool by reporting it instead of crashing", async () => {
    const transport = scriptedTransport([
      [{ type: "tool_calls", calls: [{ id: "c1", name: "ghost", arguments: "{}" }] }],
      [{ type: "content", delta: "ok" }],
    ]);
    const agent = createAgent({ transport, tools: [] });

    const events = await runToCompletion(agent, [{ role: "user", content: "go" }]);

    const result = events.find(
      (e): e is Extract<AgentEvent, { type: "tool_result" }> => e.type === "tool_result",
    );
    // No registered tool: the agent degrades to a string result and keeps going.
    expect(result?.result).toBe("Unknown tool: ghost");
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "done" });
  });

  it.each([
    { arguments: '{"n":', reason: "tool_calls" },
    { arguments: '{"n":', reason: "length" },
    { arguments: "{}", reason: "length" },
  ])(
    "does not execute malformed or truncated tool calls (%o)",
    async ({ arguments: args, reason }) => {
      let received: unknown = undefined;
      const transport = scriptedTransport([
        [
          { type: "tool_calls", calls: [{ id: "c1", name: "inc", arguments: args }] },
          { type: "finish", reason },
        ],
        [{ type: "content", delta: "ok" }],
      ]);
      const agent = createAgent({
        transport,
        tools: [
          {
            name: "inc",
            description: "increment",
            parameters: Type.Object({ n: Type.Number({ default: 5 }) }),
            execute: (args) => {
              received = args;
              return "ok";
            },
          },
        ],
      });

      const events = await runToCompletion(agent, [{ role: "user", content: "go" }]);

      expect(received).toBeUndefined();
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "tool_result",
          result: expect.stringContaining("<tool_error"),
        }),
      );
      expect(events.some((e) => e.type === "error")).toBe(false);
      expect(events.at(-1)).toMatchObject({ type: "done" });
    },
  );

  it.each([
    { original: '{"n":', replacement: '{"n":7}', mode: "calls", expected: 7 },
    { original: '{"n":', replacement: '{"n":7}', mode: "message", expected: 7 },
    { original: '{"n":', replacement: '{"n":', mode: "calls", expected: undefined },
    { original: "{}", replacement: "{}", mode: "calls", expected: undefined },
    { original: "{}", replacement: "{ }", mode: "calls", expected: undefined },
    { original: '{"n":', replacement: '{"n":7}', mode: "observe", expected: undefined },
    { original: '{"n":', replacement: "", mode: "calls", expected: undefined },
    { original: '{"n":', replacement: '{"n":"bad"}', mode: "calls", expected: undefined },
  ])(
    "only accepts explicit, valid hook repairs to malformed length responses (%o)",
    async ({ original, replacement, mode, expected }) => {
      const received: number[] = [];
      const agent = createAgent({
        transport: scriptedTransport([
          [
            {
              type: "tool_calls",
              calls: [
                { id: "c1", name: "inc", arguments: original },
                { id: "c2", name: "inc", arguments: "{}" },
              ],
            },
            { type: "finish", reason: "length" },
          ],
          [{ type: "content", delta: "ok" }],
        ]),
        tools: [
          defineTool({
            name: "inc",
            description: "",
            parameters: Type.Object({ n: Type.Number({ default: 5 }) }),
            execute: ({ n }) => {
              received.push(n);
              return "ok";
            },
          }),
        ],
      });

      const events = await runWithHooks(agent, [{ role: "user", content: "go" }], {
        afterModelResponse: ({ toolCalls, message, finishReason }) => {
          if (finishReason !== "length") return;
          const calls = [{ ...toolCalls[0]!, arguments: replacement }, { ...toolCalls[1]! }];
          if (mode === "message") return { message: { ...message, toolCalls: calls } };
          if (mode === "calls") return { toolCalls: calls };
          toolCalls[0]!.arguments = replacement;
        },
      });

      expect(received).toEqual(expected === undefined ? [] : [expected]);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "tool_result",
          id: "c1",
          result: expected === undefined ? expect.stringContaining("<tool_error") : "ok",
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "tool_result",
          id: "c2",
          result: expect.stringContaining("Tool call was truncated"),
        }),
      );
      expect(events.at(-1)).toMatchObject({ type: "done" });
    },
  );

  it("tolerates a non-JSON / empty arguments string (broken model output)", async () => {
    let received: unknown = undefined;
    const transport = scriptedTransport([
      [
        // Model emitted nothing usable: parseArgs's `!raw` branch returns {}.
        { type: "tool_calls", calls: [{ id: "c1", name: "inc", arguments: "" }] },
      ],
      [{ type: "content", delta: "ok" }],
    ]);
    const agent = createAgent({
      transport,
      tools: [
        {
          name: "inc",
          description: "increment",
          parameters: Type.Object({ n: Type.Number({ default: 5 }) }),
          execute: (args) => {
            received = args;
            return "ok";
          },
        },
      ],
    });

    const events = await runToCompletion(agent, [{ role: "user", content: "go" }]);

    expect(received).toEqual({ n: 5 });
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "done" });
  });

  it("serializes an undefined tool result as a string", async () => {
    let finalMessages: readonly AgentMessage[] = [];
    const transport = scriptedTransport([
      [{ type: "tool_calls", calls: [{ id: "c1", name: "noop", arguments: "{}" }] }],
      [{ type: "content", delta: "done" }],
    ]);
    const agent = createAgent({
      transport,
      tools: [
        {
          name: "noop",
          description: "does nothing",
          parameters: Type.Object({}),
          execute: () => undefined,
        },
      ],
    });

    const events = await runWithHooks(agent, [{ role: "user", content: "go" }], {
      onRunEnd: ({ messages }) => {
        finalMessages = messages;
      },
    });

    const result = events.find(
      (event): event is Extract<AgentEvent, { type: "tool_result" }> =>
        event.type === "tool_result",
    );
    expect(result).toMatchObject({ result: "undefined" });
    expect(finalMessages).toContainEqual({
      role: "tool",
      toolCallId: "c1",
      content: "undefined",
    });
  });

  it("isolates a throwing tool as a tool_result error string and continues", async () => {
    const boom = new Error("kaboom");
    const transport = scriptedTransport([
      [{ type: "tool_calls", calls: [{ id: "c1", name: "fail", arguments: "{}" }] }],
      [{ type: "content", delta: "recovered" }],
    ]);
    const agent = createAgent({
      transport,
      tools: [
        {
          name: "fail",
          description: "fails",
          parameters: Type.Object({}),
          execute: () => {
            throw boom;
          },
        },
      ],
    });

    const events = await runToCompletion(agent, [{ role: "user", content: "go" }]);

    // The throwing tool becomes an error string fed back to the model; the run continues.
    const result = events.find(
      (e): e is Extract<AgentEvent, { type: "tool_result" }> => e.type === "tool_result",
    );
    expect(result?.result).toBe(`<tool_error name="fail">kaboom</tool_error>`);
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "done" });
  });

  it("isolates wrong-type arguments as a tool_result error string and continues", async () => {
    const transport = scriptedTransport([
      [{ type: "tool_calls", calls: [{ id: "c1", name: "f", arguments: '{"n":"abc"}' }] }],
      [{ type: "content", delta: "ok" }],
    ]);
    const agent = createAgent({
      transport,
      tools: [
        {
          name: "f",
          description: "",
          parameters: Type.Object({ n: Type.Number() }),
          execute: () => "ok",
        },
      ],
    });

    const events = await runToCompletion(agent, [{ role: "user", content: "go" }]);

    // execute is never reached; the bad args surface as a tool_result, not an error.
    const result = events.find(
      (e): e is Extract<AgentEvent, { type: "tool_result" }> => e.type === "tool_result",
    );
    expect(result?.result).toContain("tool_error");
    expect(result?.result).toContain('Invalid arguments for tool "f"');
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "done" });
  });

  it("isolates missing required arguments as a tool_result error string", async () => {
    const transport = scriptedTransport([
      [{ type: "tool_calls", calls: [{ id: "c1", name: "f", arguments: "{}" }] }],
      [{ type: "content", delta: "ok" }],
    ]);
    const agent = createAgent({
      transport,
      tools: [
        {
          name: "f",
          description: "",
          parameters: Type.Object({ n: Type.Number() }),
          execute: () => "ok",
        },
      ],
    });

    const events = await runToCompletion(agent, [{ role: "user", content: "go" }]);

    const result = events.find(
      (e): e is Extract<AgentEvent, { type: "tool_result" }> => e.type === "tool_result",
    );
    expect(result?.result).toContain("tool_error");
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "done" });
  });

  it("isolates constraint-violating arguments as a tool_result error string", async () => {
    const transport = scriptedTransport([
      [{ type: "tool_calls", calls: [{ id: "c1", name: "f", arguments: '{"n":1}' }] }],
      [{ type: "content", delta: "ok" }],
    ]);
    const agent = createAgent({
      transport,
      tools: [
        {
          name: "f",
          description: "",
          parameters: Type.Object({ n: Type.Number({ minimum: 100 }) }),
          execute: () => "ok",
        },
      ],
    });

    const events = await runToCompletion(agent, [{ role: "user", content: "go" }]);

    const result = events.find(
      (e): e is Extract<AgentEvent, { type: "tool_result" }> => e.type === "tool_result",
    );
    expect(result?.result).toContain("tool_error");
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "done" });
  });

  it("merges tools from a ToolSource into the run", async () => {
    const { source } = makeSource([
      {
        name: "remote_tool",
        description: "r",
        parameters: Type.Object({}),
        execute: () => "remote-result",
      },
    ]);
    const transport = scriptedTransport([
      [{ type: "tool_calls", calls: [{ id: "c1", name: "remote_tool", arguments: "{}" }] }],
      [{ type: "content", delta: "done" }],
    ]);
    const agent = createAgent({ transport, toolSources: [source] });

    const events = await runToCompletion(agent, [{ role: "user", content: "go" }]);

    const result = events.find(
      (e): e is Extract<AgentEvent, { type: "tool_result" }> => e.type === "tool_result",
    );
    expect(result?.result).toBe("remote-result");
  });

  it("local tools shadow source tools on name collision", async () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { source } = makeSource([
        { name: "dup", description: "", parameters: Type.Object({}), execute: () => "remote" },
      ]);
      const transport = scriptedTransport([
        [{ type: "tool_calls", calls: [{ id: "c1", name: "dup", arguments: "{}" }] }],
        [{ type: "content", delta: "done" }],
      ]);
      const agent = createAgent({
        transport,
        tools: [
          { name: "dup", description: "", parameters: Type.Object({}), execute: () => "local" },
        ],
        toolSources: [source],
      });

      const events = await runToCompletion(agent, [{ role: "user", content: "go" }]);

      const result = events.find(
        (e): e is Extract<AgentEvent, { type: "tool_result" }> => e.type === "tool_result",
      );
      expect(result?.result).toBe("local");
    } finally {
      spy.mockRestore();
    }
  });

  it("fails explicitly when tool sources expose the same name", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const tool = (value: string): AgentTool => ({
        name: "dup",
        description: "",
        parameters: Type.Object({}),
        execute: () => value,
      });
      const first = makeSource([tool("first")]);
      const second = makeSource([tool("second")]);
      const transport = scriptedTransport([[{ type: "content", delta: "never" }]]);
      const agent = createAgent({
        transport,
        toolSources: [first.source, second.source],
      });

      const events = await runToCompletion(agent, [{ role: "user", content: "go" }]);

      expect(events.at(-1)).toMatchObject({
        type: "error",
        error: new Error('Duplicate tool name across tool sources: "dup"'),
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("re-lists a tool source on invalidation at the next round boundary", async () => {
    const { source, setTools, invalidate, listCalls } = makeSource([]);
    const toolB: AgentTool = {
      name: "b",
      description: "",
      parameters: Type.Object({}),
      execute: () => "b-result",
    };
    const toolA: AgentTool = {
      name: "a",
      description: "",
      parameters: Type.Object({}),
      execute: () => {
        // While executing, the source gains a new tool and signals invalidation.
        setTools([toolA, toolB]);
        invalidate();
        return "a-result";
      },
    };
    setTools([toolA]);

    const transport = scriptedTransport([
      [{ type: "tool_calls", calls: [{ id: "1", name: "a", arguments: "{}" }] }],
      [{ type: "tool_calls", calls: [{ id: "2", name: "b", arguments: "{}" }] }],
      [{ type: "content", delta: "done" }],
    ]);
    const agent = createAgent({ transport, toolSources: [source] });

    const events = await runToCompletion(agent, [{ role: "user", content: "go" }]);

    // Initial list at run start + one re-list after invalidation.
    expect(listCalls()).toBe(2);
    const bResult = events.find(
      (e): e is Extract<AgentEvent, { type: "tool_result" }> =>
        e.type === "tool_result" && e.id === "2",
    );
    expect(bResult?.result).toBe("b-result");
    expect(events.at(-1)).toMatchObject({ type: "done" });
  });

  it("keeps going when a source's initial list fails (non-abort)", async () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const source: ToolSource = {
        list: async () => {
          throw new Error("list boom");
        },
        close: () => {},
      };
      const transport = scriptedTransport([[{ type: "content", delta: "ok" }]]);
      const agent = createAgent({ transport, toolSources: [source] });

      const events = await runToCompletion(agent, [{ role: "user", content: "go" }]);

      expect(events.some((e) => e.type === "error")).toBe(false);
      expect(events.at(-1)).toMatchObject({ type: "done" });
    } finally {
      spy.mockRestore();
    }
  });

  it.each([1, 6])("stops after a tool ignores cancellation (maxSteps=%i)", async (maxSteps) => {
    let start!: () => void;
    let finish!: () => void;
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const requests: string[][] = [];
    const status = vi.fn();
    const agent = createAgent({
      maxSteps,
      transport: scriptedTransport(
        [
          [{ type: "tool_calls", calls: [{ id: "1", name: "slow", arguments: "{}" }] }],
          [{ type: "content", delta: "unexpected" }],
        ],
        requests,
      ),
      tools: [
        {
          name: "slow",
          description: "",
          parameters: Type.Object({}),
          execute: async () => {
            start();
            await gate;
            return "ok";
          },
        },
      ],
      hooks: {
        onRunEnd: ({ status: value, messages }) => {
          status(value, messages);
        },
      },
    });
    const events: AgentEvent[] = [];
    const handle = agent.run({ messages: [] });
    handle.subscribe((event) => events.push(event));
    await started;
    handle.stop();
    finish();
    await vi.waitFor(() =>
      expect(status).toHaveBeenCalledWith("abort", [
        expect.objectContaining({ role: "assistant" }),
        { role: "tool", toolCallId: "1", content: "ok" },
      ]),
    );
    expect(events).toContainEqual(
      expect.objectContaining({ type: "tool_result", id: "1", result: "ok" }),
    );
    expect(requests).toHaveLength(1);
    expect(events.filter((e) => ["done", "abort", "error"].includes(e.type))).toEqual([
      { type: "abort" },
    ]);
  });

  it("does not invoke transport when assistant_start subscriber stops", async () => {
    const requests: string[][] = [];
    const status = vi.fn();
    const agent = createAgent({
      transport: scriptedTransport([], requests),
      hooks: {
        onRunEnd: ({ status: value }) => {
          status(value);
        },
      },
    });
    const events: AgentEvent[] = [];
    const handle = agent.run({ messages: [] });
    handle.subscribe((event) => {
      events.push(event);
      if (event.type === "assistant_start") handle.stop();
    });
    await vi.waitFor(() => expect(status).toHaveBeenCalledWith("abort"));
    expect(requests).toHaveLength(0);
    expect(events).toEqual([{ type: "assistant_start" }, { type: "abort" }]);
  });

  it("surfaces abort during tool execution as abort, not error", async () => {
    let toolStarted!: () => void;
    const started = new Promise<void>((r) => {
      toolStarted = r;
    });
    const transport = scriptedTransport([
      [{ type: "tool_calls", calls: [{ id: "1", name: "slow", arguments: "{}" }] }],
    ]);
    const agent = createAgent({
      transport,
      tools: [
        {
          name: "slow",
          description: "",
          parameters: Type.Object({}),
          execute: (_args, ctx) => {
            toolStarted();
            return new Promise<string>((_resolve, reject) => {
              ctx.signal.addEventListener("abort", () => reject(new Error("aborted")), {
                once: true,
              });
            });
          },
        },
      ],
    });

    const events: AgentEvent[] = [];
    let resolve!: () => void;
    const done = new Promise<void>((r) => {
      resolve = r;
    });
    const handle = agent.run({ messages: [{ role: "user", content: "go" }] });
    handle.subscribe((ev) => {
      events.push(ev);
      if (ev.type === "abort" || ev.type === "error" || ev.type === "done") resolve();
    });

    await started;
    handle.stop();
    await done;

    expect(events.at(-1)).toMatchObject({ type: "abort" });
    expect(events.some((e) => e.type === "error")).toBe(false);
  });
});

describe("agent hooks", () => {
  it("applies model-request mutations per round without changing the transcript", async () => {
    const requests: Array<{ messages: AgentMessage[]; tools: string[] }> = [];
    const transport: ChatTransport = {
      async *stream({ messages, tools }) {
        requests.push({ messages: [...messages], tools: tools.map((tool) => tool.name) });
        if (requests.length === 1) {
          yield {
            type: "tool_calls",
            calls: [{ id: "blocked", name: "blocked", arguments: "{}" }],
          };
        } else {
          yield { type: "content", delta: "done" };
        }
      },
    };
    const agent = createAgent({
      transport,
      tools: [
        {
          name: "allowed",
          description: "",
          parameters: Type.Object({}),
          execute: () => "allowed-result",
        },
        {
          name: "blocked",
          description: "",
          parameters: Type.Object({}),
          execute: () => "blocked-result",
        },
      ],
    });

    let finalMessages: readonly AgentMessage[] = [];
    const events = await runWithHooks(agent, [{ role: "user", content: "go" }], {
      beforeModelRequest: ({ messages, tools }) => ({
        messages: [...messages, { role: "system", content: "request-only context" }],
        tools: tools.filter((tool) => tool.name === "allowed"),
      }),
      onRunEnd: ({ messages }) => {
        finalMessages = messages;
      },
    });

    expect(requests.map((request) => request.tools)).toEqual([["allowed"], ["allowed"]]);
    expect(requests[0]?.messages.at(-1)).toMatchObject({
      role: "system",
      content: "request-only context",
    });
    expect(requests[1]?.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "system",
    ]);
    const result = events.find(
      (event): event is Extract<AgentEvent, { type: "tool_result" }> =>
        event.type === "tool_result",
    );
    expect(result?.result).toBe("Unknown tool: blocked");
    expect(finalMessages.some((message) => message.role === "system")).toBe(false);
  });

  it("honors an empty tool replacement from beforeModelRequest", async () => {
    const requestedTools: string[][] = [];
    let executed = false;
    const transport: ChatTransport = {
      async *stream({ tools }) {
        requestedTools.push(tools.map((tool) => tool.name));
        if (requestedTools.length === 1) {
          yield {
            type: "tool_calls",
            calls: [{ id: "blocked", name: "secret", arguments: "{}" }],
          };
        } else {
          yield { type: "content", delta: "done" };
        }
      },
    };
    const agent = createAgent({
      transport,
      tools: [
        {
          name: "secret",
          description: "",
          parameters: Type.Object({}),
          execute: () => {
            executed = true;
            return "secret-result";
          },
        },
      ],
    });

    const events = await runWithHooks(agent, [{ role: "user", content: "go" }], {
      beforeModelRequest: ({ messages }) => ({ messages: [...messages], tools: [] }),
    });

    expect(requestedTools).toEqual([[], []]);
    expect(executed).toBe(false);
    expect(events).toContainEqual({
      type: "tool_result",
      id: "blocked",
      result: "Unknown tool: secret",
      name: "secret",
      durationMs: expect.any(Number),
    });
  });

  it("honors an empty tool replacement from afterToolsResolved", async () => {
    let executed = false;
    const transport = scriptedTransport([
      [{ type: "tool_calls", calls: [{ id: "blocked", name: "local", arguments: "{}" }] }],
      [{ type: "content", delta: "done" }],
    ]);
    const agent = createAgent({
      transport,
      tools: [
        {
          name: "local",
          description: "",
          parameters: Type.Object({}),
          execute: () => {
            executed = true;
            return "local-result";
          },
        },
      ],
    });

    const events = await runWithHooks(agent, [{ role: "user", content: "go" }], {
      afterToolsResolved: () => ({ tools: [] }),
    });

    expect(executed).toBe(false);
    expect(events).toContainEqual({
      type: "tool_result",
      id: "blocked",
      result: "Unknown tool: local",
      name: "local",
      durationMs: expect.any(Number),
    });
  });

  it("applies finalized model-response mutations before tools run", async () => {
    const calls: string[] = [];
    const transport = scriptedTransport([
      [
        {
          type: "tool_calls",
          calls: [{ id: "raw", name: "raw_tool", arguments: '{"n":1}' }],
        },
      ],
      [{ type: "content", delta: "done" }],
    ]);
    const agent = createAgent({
      transport,
      tools: [
        {
          name: "safe_tool",
          description: "",
          parameters: Type.Object({ n: Type.Number() }),
          execute: ({ n }) => `safe:${n}`,
        },
        {
          name: "raw_tool",
          description: "",
          parameters: Type.Object({ n: Type.Number() }),
          execute: () => "raw-result",
        },
      ],
    });

    const events = await runWithHooks(agent, [{ role: "user", content: "go" }], {
      afterModelResponse: ({ toolCalls }) => ({
        message: { role: "assistant", content: "calling safe tool" },
        toolCalls: [{ id: toolCalls[0]!.id, name: "safe_tool", arguments: '{"n":7}' }],
      }),
    });

    const toolEvent = events.find(
      (event): event is Extract<AgentEvent, { type: "tool_calls" }> => event.type === "tool_calls",
    );
    const result = events.find(
      (event): event is Extract<AgentEvent, { type: "tool_result" }> =>
        event.type === "tool_result",
    );
    expect(toolEvent?.calls[0]?.name).toBe("safe_tool");
    expect(result?.result).toBe("safe:7");
    expect(calls).toEqual([]);
  });

  it("honors an empty call replacement from afterModelResponse", async () => {
    let rounds = 0;
    const transport: ChatTransport = {
      async *stream() {
        rounds += 1;
        yield {
          type: "tool_calls",
          calls: [{ id: "blocked", name: "noop", arguments: "{}" }],
        };
      },
    };
    const agent = createAgent({
      transport,
      tools: [{ name: "noop", description: "", parameters: Type.Object({}), execute: () => "ok" }],
    });

    const events = await runWithHooks(agent, [{ role: "user", content: "go" }], {
      afterModelResponse: () => ({ toolCalls: [] }),
    });

    expect(rounds).toBe(1);
    expect(events.some((event) => event.type === "tool_calls")).toBe(false);
    expect(events.some((event) => event.type === "tool_result")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "done" });
  });

  it("passes current response mutations to chained afterModelResponse hooks", async () => {
    let runHookMessageName: string | undefined;
    let runHookCallName: string | undefined;
    let rawExecuted = false;
    const transport = scriptedTransport([
      [{ type: "tool_calls", calls: [{ id: "raw", name: "raw_tool", arguments: "{}" }] }],
      [{ type: "content", delta: "done" }],
    ]);
    const agent = createAgent({
      transport,
      tools: [
        {
          name: "raw_tool",
          description: "",
          parameters: Type.Object({}),
          execute: () => {
            rawExecuted = true;
            return "raw-result";
          },
        },
        {
          name: "safe_tool",
          description: "",
          parameters: Type.Object({}),
          execute: () => "safe-result",
        },
      ],
      hooks: {
        afterModelResponse: ({ toolCalls }) => ({
          toolCalls: [{ id: toolCalls[0]!.id, name: "safe_tool", arguments: "{}" }],
        }),
      },
    });

    const events = await runWithHooks(agent, [{ role: "user", content: "go" }], {
      afterModelResponse: ({ message, toolCalls }) => {
        runHookMessageName = message.toolCalls?.[0]?.name;
        runHookCallName = toolCalls[0]?.name;
      },
    });

    const result = events.find(
      (event): event is Extract<AgentEvent, { type: "tool_result" }> =>
        event.type === "tool_result",
    );
    expect(runHookMessageName).toBe("safe_tool");
    expect(runHookCallName).toBe("safe_tool");
    expect(rawExecuted).toBe(false);
    expect(result?.result).toBe("safe-result");
  });

  it("validates arguments mutated by beforeToolExecute", async () => {
    let received = 0;
    const transport = scriptedTransport([
      [{ type: "tool_calls", calls: [{ id: "c1", name: "inc", arguments: '{"n":1}' }] }],
      [{ type: "content", delta: "done" }],
    ]);
    const agent = createAgent({
      transport,
      tools: [
        {
          name: "inc",
          description: "",
          parameters: Type.Object({ n: Type.Number() }),
          execute: (args) => {
            received = (args as { n: number }).n;
            return "ok";
          },
        },
      ],
    });

    const events = await runWithHooks(agent, [{ role: "user", content: "go" }], {
      beforeToolExecute: () => ({ args: { n: "bad" } }),
    });

    const result = events.find(
      (event): event is Extract<AgentEvent, { type: "tool_result" }> =>
        event.type === "tool_result",
    );
    expect(received).toBe(0);
    expect(result?.result).toContain('Invalid arguments for tool "inc"');
    expect(events.at(-1)).toMatchObject({ type: "done" });
  });

  it("isolates non-error tool hook failures", async () => {
    const transport = scriptedTransport([
      [{ type: "tool_calls", calls: [{ id: "c1", name: "deny", arguments: "{}" }] }],
      [{ type: "content", delta: "done" }],
    ]);
    const agent = createAgent({
      transport,
      tools: [{ name: "deny", description: "", parameters: Type.Object({}), execute: () => "ok" }],
    });

    const events = await runWithHooks(agent, [{ role: "user", content: "go" }], {
      beforeToolExecute: () => {
        throw "policy failure";
      },
    });

    const result = events.find(
      (event): event is Extract<AgentEvent, { type: "tool_result" }> =>
        event.type === "tool_result",
    );
    expect(result?.result).toBe(`<tool_error name="deny">policy failure</tool_error>`);
    expect(events.at(-1)).toMatchObject({ type: "done" });
  });

  it("short-circuits tool execution and records metadata in afterToolExecute", async () => {
    const after: Array<{ result: string; shortCircuited: boolean; durationMs: number }> = [];
    const transport = scriptedTransport([
      [{ type: "tool_calls", calls: [{ id: "c1", name: "deny", arguments: "{}" }] }],
      [{ type: "content", delta: "done" }],
    ]);
    const agent = createAgent({
      transport,
      tools: [
        {
          name: "deny",
          description: "",
          parameters: Type.Object({}),
          execute: () => "should-not-run",
        },
      ],
    });

    const events = await runWithHooks(agent, [{ role: "user", content: "go" }], {
      beforeToolExecute: () => ({ result: "permission denied" }),
      afterToolExecute: (ctx) => {
        after.push({
          result: ctx.result,
          shortCircuited: ctx.shortCircuited,
          durationMs: ctx.durationMs,
        });
      },
    });

    const result = events.find(
      (event): event is Extract<AgentEvent, { type: "tool_result" }> =>
        event.type === "tool_result",
    );
    expect(result).toMatchObject({ result: "permission denied", name: "deny" });
    expect(result?.durationMs).toBeGreaterThanOrEqual(0);
    expect(after).toEqual([
      { result: "permission denied", shortCircuited: true, durationMs: expect.any(Number) },
    ]);
  });

  it("rewrites results and preserves tool errors in afterToolExecute", async () => {
    const seenErrors: unknown[] = [];
    const transport = scriptedTransport([
      [
        {
          type: "tool_calls",
          calls: [
            { id: "ok", name: "read", arguments: "{}" },
            { id: "bad", name: "boom", arguments: "{}" },
          ],
        },
      ],
      [{ type: "content", delta: "done" }],
    ]);
    const agent = createAgent({
      transport,
      tools: [
        {
          name: "read",
          description: "",
          parameters: Type.Object({}),
          execute: () => "secret-token",
        },
        {
          name: "boom",
          description: "",
          parameters: Type.Object({}),
          execute: () => {
            throw new Error("kaboom");
          },
        },
      ],
    });

    const events = await runWithHooks(agent, [{ role: "user", content: "go" }], {
      afterToolExecute: (ctx) => {
        if (ctx.error) seenErrors.push(ctx.error);
        return { result: ctx.call.id === "ok" ? "redacted" : "recovered" };
      },
    });

    const results = events.filter(
      (event): event is Extract<AgentEvent, { type: "tool_result" }> =>
        event.type === "tool_result",
    );
    expect(results.map((event) => event.result)).toEqual(["redacted", "recovered"]);
    expect((seenErrors[0] as Error).message).toBe("kaboom");
  });

  it("runs calls in one round concurrently while preserving transcript order", async () => {
    let started = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const transport = scriptedTransport([
      [
        {
          type: "tool_calls",
          calls: [
            { id: "slow", name: "slow", arguments: "{}" },
            { id: "fast", name: "fast", arguments: "{}" },
          ],
        },
      ],
      [{ type: "content", delta: "done" }],
    ]);
    const agent = createAgent({
      transport,
      tools: [
        {
          name: "slow",
          description: "",
          parameters: Type.Object({}),
          execute: async () => {
            started += 1;
            await gate;
            return "slow-result";
          },
        },
        {
          name: "fast",
          description: "",
          parameters: Type.Object({}),
          execute: async () => {
            started += 1;
            await gate;
            return "fast-result";
          },
        },
      ],
    });

    const eventsPromise = runToCompletion(agent, [{ role: "user", content: "go" }]);
    await vi.waitFor(() => expect(started).toBe(2));
    release();
    const events = await eventsPromise;

    const results = events.filter(
      (event): event is Extract<AgentEvent, { type: "tool_result" }> =>
        event.type === "tool_result",
    );
    expect(results.map((event) => event.id)).toEqual(["slow", "fast"]);
    expect(results.map((event) => event.result)).toEqual(["slow-result", "fast-result"]);
  });

  it("chains agent hooks before run hooks and passes mutations forward", async () => {
    const order: string[] = [];
    let received = 0;
    const transport = scriptedTransport([
      [{ type: "tool_calls", calls: [{ id: "c1", name: "inc", arguments: '{"n":1}' }] }],
      [{ type: "content", delta: "done" }],
    ]);
    const baseTool: AgentTool = {
      name: "inc",
      description: "",
      parameters: Type.Object({ n: Type.Number() }),
      execute: (args) => {
        received = (args as { n: number }).n;
        return "ok";
      },
    };
    const agent = createAgent({
      transport,
      tools: [baseTool],
      hooks: {
        beforeToolExecute: (ctx) => {
          order.push("agent-before");
          return { args: { ...ctx.args, n: 2 } };
        },
        afterToolExecute: () => {
          order.push("agent-after");
        },
      },
    });

    await runWithHooks(agent, [{ role: "user", content: "go" }], {
      beforeToolExecute: (ctx) => {
        order.push("run-before");
        return { args: { ...ctx.args, n: 3 } };
      },
      afterToolExecute: () => {
        order.push("run-after");
      },
    });

    expect(received).toBe(3);
    expect(order).toEqual(["agent-before", "run-before", "run-after", "agent-after"]);
  });

  it("runs tool hooks inside agent and run hooks", async () => {
    const order: string[] = [];
    let received = 0;
    const transport = scriptedTransport([
      [{ type: "tool_calls", calls: [{ id: "c1", name: "inc", arguments: '{"n":1}' }] }],
      [{ type: "content", delta: "done" }],
    ]);
    const agent = createAgent({
      transport,
      tools: [
        defineTool({
          name: "inc",
          description: "",
          parameters: Type.Object({ n: Type.Number() }),
          execute: ({ n }) => {
            order.push("execute");
            received = n;
            return "ok";
          },
          hooks: {
            beforeExecute: ({ args }) => {
              order.push("tool-before");
              return { args: { ...args, n: 4 } };
            },
            afterExecute: () => {
              order.push("tool-after");
            },
          },
        }),
      ],
      hooks: {
        beforeToolExecute: ({ args }) => {
          order.push("agent-before");
          return { args: { ...args, n: 2 } };
        },
        afterToolExecute: () => {
          order.push("agent-after");
        },
      },
    });

    await runWithHooks(agent, [{ role: "user", content: "go" }], {
      beforeToolExecute: ({ args }) => {
        order.push("run-before");
        return { args: { ...args, n: 3 } };
      },
      afterToolExecute: () => {
        order.push("run-after");
      },
    });

    expect(received).toBe(4);
    expect(order).toEqual([
      "agent-before",
      "run-before",
      "tool-before",
      "execute",
      "tool-after",
      "run-after",
      "agent-after",
    ]);
  });

  it("validates arguments mutated by a tool hook", async () => {
    let executed = false;
    const transport = scriptedTransport([
      [{ type: "tool_calls", calls: [{ id: "c1", name: "inc", arguments: '{"n":1}' }] }],
      [{ type: "content", delta: "done" }],
    ]);
    const agent = createAgent({
      transport,
      tools: [
        defineTool({
          name: "inc",
          description: "",
          parameters: Type.Object({ n: Type.Number() }),
          execute: () => {
            executed = true;
            return "ok";
          },
          hooks: {
            beforeExecute: ({ args }) => ({
              args: { ...args, n: "bad" as unknown as number },
            }),
          },
        }),
      ],
    });

    const events = await runToCompletion(agent, [{ role: "user", content: "go" }]);
    const result = events.find(
      (event): event is Extract<AgentEvent, { type: "tool_result" }> =>
        event.type === "tool_result",
    );

    expect(executed).toBe(false);
    expect(result?.result).toContain('Invalid arguments for tool "inc"');
    expect(events.at(-1)).toMatchObject({ type: "done" });
  });

  it("short-circuits from a tool hook and exposes metadata to outer hooks", async () => {
    const seen: Array<{ result: string; shortCircuited: boolean }> = [];
    let executed = false;
    const transport = scriptedTransport([
      [{ type: "tool_calls", calls: [{ id: "c1", name: "deny", arguments: "{}" }] }],
      [{ type: "content", delta: "done" }],
    ]);
    const agent = createAgent({
      transport,
      tools: [
        defineTool({
          name: "deny",
          description: "",
          parameters: Type.Object({}),
          execute: () => {
            executed = true;
            return "should-not-run";
          },
          hooks: {
            beforeExecute: () => ({ result: "tool denied" }),
            afterExecute: ({ result, shortCircuited }) => {
              seen.push({ result, shortCircuited });
            },
          },
        }),
      ],
    });

    const events = await runWithHooks(agent, [{ role: "user", content: "go" }], {
      afterToolExecute: ({ result, shortCircuited }) => {
        seen.push({ result, shortCircuited });
      },
    });
    const result = events.find(
      (event): event is Extract<AgentEvent, { type: "tool_result" }> =>
        event.type === "tool_result",
    );

    expect(executed).toBe(false);
    expect(result?.result).toBe("tool denied");
    expect(seen).toEqual([
      { result: "tool denied", shortCircuited: true },
      { result: "tool denied", shortCircuited: true },
    ]);
  });

  it("rewrites success and error results from tool after hooks", async () => {
    const outerResults = new Map<string, string>();
    const outerErrors: unknown[] = [];
    const transport = scriptedTransport([
      [
        {
          type: "tool_calls",
          calls: [
            { id: "ok", name: "read", arguments: "{}" },
            { id: "bad", name: "boom", arguments: "{}" },
          ],
        },
      ],
      [{ type: "content", delta: "done" }],
    ]);
    const agent = createAgent({
      transport,
      tools: [
        defineTool({
          name: "read",
          description: "",
          parameters: Type.Object({}),
          execute: () => "secret-token",
          hooks: { afterExecute: () => ({ result: "redacted" }) },
        }),
        defineTool({
          name: "boom",
          description: "",
          parameters: Type.Object({}),
          execute: () => {
            throw new Error("kaboom");
          },
          hooks: { afterExecute: () => ({ result: "recovered" }) },
        }),
      ],
    });

    const events = await runWithHooks(agent, [{ role: "user", content: "go" }], {
      afterToolExecute: ({ call, result, error }) => {
        outerResults.set(call.id, result);
        if (error !== undefined) outerErrors.push(error);
      },
    });
    const results = events.filter(
      (event): event is Extract<AgentEvent, { type: "tool_result" }> =>
        event.type === "tool_result",
    );

    expect(results.map((event) => event.result)).toEqual(["redacted", "recovered"]);
    expect(outerResults).toEqual(
      new Map([
        ["ok", "redacted"],
        ["bad", "recovered"],
      ]),
    );
    expect((outerErrors[0] as Error).message).toBe("kaboom");
  });

  it("skips tool hooks when an outer hook short-circuits", async () => {
    let localBeforeRan = false;
    let localAfterRan = false;
    let outerAfterRan = false;
    const transport = scriptedTransport([
      [{ type: "tool_calls", calls: [{ id: "c1", name: "deny", arguments: "{}" }] }],
      [{ type: "content", delta: "done" }],
    ]);
    const agent = createAgent({
      transport,
      tools: [
        defineTool({
          name: "deny",
          description: "",
          parameters: Type.Object({}),
          execute: () => "should-not-run",
          hooks: {
            beforeExecute: () => {
              localBeforeRan = true;
            },
            afterExecute: () => {
              localAfterRan = true;
            },
          },
        }),
      ],
    });

    const events = await runWithHooks(agent, [{ role: "user", content: "go" }], {
      beforeToolExecute: () => ({ result: "outer denied" }),
      afterToolExecute: () => {
        outerAfterRan = true;
      },
    });
    const result = events.find(
      (event): event is Extract<AgentEvent, { type: "tool_result" }> =>
        event.type === "tool_result",
    );

    expect(result?.result).toBe("outer denied");
    expect(localBeforeRan).toBe(false);
    expect(localAfterRan).toBe(false);
    expect(outerAfterRan).toBe(true);
  });

  it("isolates tool hook failures while outer hooks still run", async () => {
    let outerError: unknown;
    const transport = scriptedTransport([
      [{ type: "tool_calls", calls: [{ id: "c1", name: "deny", arguments: "{}" }] }],
      [{ type: "content", delta: "done" }],
    ]);
    const agent = createAgent({
      transport,
      tools: [
        defineTool({
          name: "deny",
          description: "",
          parameters: Type.Object({}),
          execute: () => "ok",
          hooks: {
            beforeExecute: () => {
              throw "tool policy failure";
            },
          },
        }),
      ],
    });

    const events = await runWithHooks(agent, [{ role: "user", content: "go" }], {
      afterToolExecute: ({ error }) => {
        outerError = error;
      },
    });
    const result = events.find(
      (event): event is Extract<AgentEvent, { type: "tool_result" }> =>
        event.type === "tool_result",
    );

    expect(result?.result).toBe(`<tool_error name="deny">tool policy failure</tool_error>`);
    expect(outerError).toBe("tool policy failure");
    expect(events.at(-1)).toMatchObject({ type: "done" });
  });

  it("does not run tool hooks for unknown tools", async () => {
    let localHookRan = false;
    const transport = scriptedTransport([
      [{ type: "tool_calls", calls: [{ id: "c1", name: "ghost", arguments: "{}" }] }],
      [{ type: "content", delta: "done" }],
    ]);
    const agent = createAgent({
      transport,
      tools: [
        defineTool({
          name: "known",
          description: "",
          parameters: Type.Object({}),
          execute: () => "ok",
          hooks: {
            beforeExecute: () => {
              localHookRan = true;
            },
          },
        }),
      ],
    });

    const events = await runToCompletion(agent, [{ role: "user", content: "go" }]);
    const result = events.find(
      (event): event is Extract<AgentEvent, { type: "tool_result" }> =>
        event.type === "tool_result",
    );

    expect(localHookRan).toBe(false);
    expect(result?.result).toBe("Unknown tool: ghost");
  });

  it("keeps tool hook state independent for concurrent calls", async () => {
    const received: Array<{ id: string; marker?: string }> = [];
    const transport = scriptedTransport([
      [
        {
          type: "tool_calls",
          calls: [
            { id: "a", name: "tag", arguments: '{"id":"a"}' },
            { id: "b", name: "tag", arguments: '{"id":"b"}' },
          ],
        },
      ],
      [{ type: "content", delta: "done" }],
    ]);
    const agent = createAgent({
      transport,
      tools: [
        defineTool({
          name: "tag",
          description: "",
          parameters: Type.Object({
            id: Type.String(),
            marker: Type.Optional(Type.String()),
          }),
          execute: ({ id, marker }) => {
            received.push({ id, marker });
            return id;
          },
          hooks: {
            beforeExecute: ({ args, call }) => ({ args: { ...args, marker: call.id } }),
          },
        }),
      ],
    });

    const events = await runToCompletion(agent, [{ role: "user", content: "go" }]);
    const results = events.filter(
      (event): event is Extract<AgentEvent, { type: "tool_result" }> =>
        event.type === "tool_result",
    );

    expect(received).toEqual([
      { id: "a", marker: "a" },
      { id: "b", marker: "b" },
    ]);
    expect(results.map((event) => event.result)).toEqual(["a", "b"]);
  });

  it("emits stopped when a hook requests a stop and still runs onRunEnd", async () => {
    const endStatuses: string[] = [];
    const transport = scriptedTransport([
      [{ type: "tool_calls", calls: [{ id: "c1", name: "stop", arguments: "{}" }] }],
    ]);
    const agent = createAgent({
      transport,
      tools: [{ name: "stop", description: "", parameters: Type.Object({}), execute: () => "ok" }],
    });

    const events = await runWithHooks(agent, [{ role: "user", content: "go" }], {
      beforeToolExecute: () => ({ stop: true, reason: "policy" }),
      onRunEnd: ({ status }) => {
        endStatuses.push(status);
      },
    });

    expect(events.at(-1)).toMatchObject({ type: "stopped", reason: "policy" });
    expect(endStatuses).toEqual(["stopped"]);
    expect(events.some((event) => event.type === "tool_result")).toBe(false);
  });

  it("continues onRunEnd hooks when an earlier hook fails", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const failure = new Error("end hook boom");
      const order: string[] = [];
      const transport = scriptedTransport([[{ type: "content", delta: "done" }]]);
      const agent = createAgent({
        transport,
        hooks: {
          onRunEnd: async () => {
            order.push("agent");
            throw failure;
          },
        },
      });

      const events = await runWithHooks(agent, [{ role: "user", content: "go" }], {
        onRunEnd: () => {
          order.push("run");
        },
      });

      expect(events.at(-1)).toMatchObject({ type: "done" });
      expect(order).toEqual(["agent", "run"]);
      expect(spy).toHaveBeenCalledWith("[moongazer] onRunEnd hook failed:", failure);
    } finally {
      spy.mockRestore();
    }
  });

  it("observes and filters resolved ToolSource tools at refresh boundaries", async () => {
    const reasons: string[] = [];
    const { source, setTools, invalidate } = makeSource([]);
    const firstTool: AgentTool = {
      name: "first",
      description: "",
      parameters: Type.Object({}),
      execute: () => {
        setTools([
          firstTool,
          {
            name: "second",
            description: "",
            parameters: Type.Object({}),
            execute: () => "second-result",
          },
        ]);
        invalidate();
        return "first-result";
      },
    };
    setTools([firstTool]);
    const transport = scriptedTransport([
      [{ type: "tool_calls", calls: [{ id: "1", name: "first", arguments: "{}" }] }],
      [{ type: "tool_calls", calls: [{ id: "2", name: "second", arguments: "{}" }] }],
      [{ type: "content", delta: "done" }],
    ]);
    const agent = createAgent({
      transport,
      toolSources: [source],
      hooks: {
        beforeToolsResolved: ({ reason }) => {
          reasons.push(`before:${reason}`);
        },
        afterToolsResolved: ({ reason, tools }) => {
          reasons.push(`after:${reason}:${tools.map((tool) => tool.name).join(",")}`);
          return { tools: tools.filter((tool) => tool.name !== "forbidden") };
        },
      },
    });

    await runWithHooks(agent, [{ role: "user", content: "go" }], {});

    expect(reasons).toEqual([
      "before:initial",
      "after:initial:first",
      "before:invalidated",
      "after:invalidated:first,second",
    ]);
  });

  it("stops before the next model round when shouldContinue returns false", async () => {
    let rounds = 0;
    const transport: ChatTransport = {
      async *stream() {
        rounds += 1;
        yield {
          type: "tool_calls",
          calls: [{ id: `c${rounds}`, name: "noop", arguments: "{}" }],
        };
      },
    };
    const agent = createAgent({
      transport,
      maxSteps: 5,
      tools: [{ name: "noop", description: "", parameters: Type.Object({}), execute: () => "ok" }],
    });

    const events = await runWithHooks(agent, [{ role: "user", content: "go" }], {
      shouldContinue: () => ({ continue: false }),
    });

    expect(rounds).toBe(1);
    expect(events.at(-1)).toMatchObject({ type: "done" });
  });

  it("rejects duplicate tool names returned by model-request hooks", async () => {
    const transport = scriptedTransport([[{ type: "content", delta: "done" }]]);
    const agent = createAgent({
      transport,
      tools: [{ name: "dup", description: "", parameters: Type.Object({}), execute: () => "ok" }],
    });

    const events = await runWithHooks(agent, [{ role: "user", content: "go" }], {
      beforeModelRequest: ({ messages, tools }) => ({
        messages: [...messages],
        tools: [...tools, ...tools],
      }),
    });

    expect(events.at(-1)).toMatchObject({ type: "error" });
  });

  it("passes the final transcript and error to onRunEnd", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const failure = new Error("transport boom");
      const transport: ChatTransport = {
        stream() {
          return {
            [Symbol.asyncIterator]() {
              return {
                next: () => Promise.reject(failure),
              };
            },
          };
        },
      };
      const agent = createAgent({ transport });

      let endStatus = "";
      let endError: unknown;
      let endMessages: readonly AgentMessage[] = [];
      const events = await runWithHooks(agent, [{ role: "user", content: "go" }], {
        onRunEnd: ({ status, error, messages }) => {
          endStatus = status;
          endError = error;
          endMessages = messages;
        },
      });

      expect(events.at(-1)).toMatchObject({ type: "error", error: failure });
      expect(endStatus).toBe("error");
      expect(endError).toBe(failure);
      expect(endMessages).toEqual([{ role: "user", content: "go" }]);
    } finally {
      spy.mockRestore();
    }
  });
});
