import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
  InMemoryTransport,
  type ServerOptions,
} from "@modelcontextprotocol/server";
import { TRPCError, initTRPC } from "@trpc/server";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createMcpServer,
  extractToolsFromProcedures,
  transformMcpProcedure,
  type McpContext,
  type McpMeta,
  type RegisterTrpcToolsOptions,
} from "../src";
import { trpcToMcpHandler } from "../src/adapters/vercel-mcp-adapter";

const t = initTRPC
  .context<{ userId: string | null }>()
  .meta<McpMeta>()
  .create();

// Procedures built from this share one `meta.mcp` object.
const mcpProcedure = t.procedure.meta({ mcp: { enabled: true } });

const appRouter = t.router({
  greet: t.procedure
    .meta({ mcp: { enabled: true, name: "say_hello", description: "Greet" } })
    .input(z.object({ name: z.string() }))
    .query(({ input, ctx }) => `Hello ${input.name} from ${ctx.userId}`),
  user: t.router({
    rename: t.procedure
      .meta({ mcp: { enabled: true } })
      .input(z.object({ id: z.string() }))
      .input(z.object({ name: z.string().optional() }))
      .output(z.object({ id: z.string(), name: z.string() }))
      .mutation(({ input }) => ({ id: input.id, name: input.name ?? "anon" })),
  }),
  length: mcpProcedure
    .input(z.object({ text: z.string().transform((s) => s.length) }))
    .query(({ input }) => ({ length: input.text })),
  shout: transformMcpProcedure(
    mcpProcedure.query(() => "hi"),
    (output) => [{ type: "text", text: output.toUpperCase() }],
  ),
  whisper: mcpProcedure.query(() => "HI"),
  fail: mcpProcedure.mutation(() => {
    throw new TRPCError({ code: "FORBIDDEN", message: "Nope" });
  }),
  hidden: t.procedure.query(() => "not a tool"),
});

// Procedures with per-procedure `meta.mcp.outputSchema` overrides.
const overrideRouter = t.router({
  plain: mcpProcedure
    .input(z.object({ id: z.string() }))
    .output(z.object({ id: z.string() }))
    .query(({ input }) => input),
  optOut: t.procedure
    .meta({ mcp: { enabled: true, outputSchema: false } })
    .input(z.object({ id: z.string() }))
    .output(z.object({ id: z.string() }))
    .query(({ input }) => input),
  optIn: t.procedure
    .meta({ mcp: { enabled: true, outputSchema: true } })
    .input(z.object({ id: z.string() }))
    .output(z.object({ id: z.string() }))
    .query(({ input }) => input),
});

async function connect(
  ctx: McpContext<typeof appRouter>,
  options?: ServerOptions & RegisterTrpcToolsOptions,
  router: typeof appRouter | typeof overrideRouter = appRouter,
) {
  const server = createMcpServer(
    { name: "test", version: "1.0.0" },
    router,
    ctx,
    options,
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

describe("extractToolsFromProcedures", () => {
  it("lists only MCP-enabled procedures, with names and merged inputs", () => {
    const tools = extractToolsFromProcedures(appRouter);

    expect(tools.map((tool) => tool.name).toSorted()).toEqual([
      "fail",
      "length",
      "say_hello",
      "shout",
      "user_rename",
      "whisper",
    ]);

    const rename = tools.find((tool) => tool.name === "user_rename");
    expect(rename?.inputSchema).toEqual({
      type: "object",
      properties: { id: { type: "string" }, name: { type: "string" } },
      required: ["id"],
    });
    expect(rename?.outputSchema).toMatchObject({ type: "object" });
    expect(rename?.annotations).toBeUndefined();

    const greet = tools.find((tool) => tool.name === "say_hello");
    expect(greet?.annotations).toEqual({ readOnlyHint: true });
  });

  it("rejects subscriptions and non-object inputs", () => {
    const subscription = t.router({
      events: mcpProcedure.subscription(async function* () {}),
    });
    const stringInput = t.router({
      echo: mcpProcedure.input(z.string()).query(({ input }) => input),
    });

    expect(() => extractToolsFromProcedures(subscription)).toThrow(
      /subscription/,
    );
    expect(() => extractToolsFromProcedures(stringInput)).toThrow(
      /object schema/,
    );
  });
});

describe("createMcpServer", () => {
  it("calls procedures with the context from the factory", async () => {
    const client = await connect(() => ({ userId: "u1" }));

    const result = await client.callTool({
      name: "say_hello",
      arguments: { name: "Ada" },
    });

    expect(result.content).toEqual([
      { type: "text", text: JSON.stringify("Hello Ada from u1") },
    ]);
  });

  it("returns structured content for procedures with an output schema", async () => {
    const client = await connect({ userId: null });

    const result = await client.callTool({
      name: "user_rename",
      arguments: { id: "1", name: "Ada" },
    });

    expect(result.structuredContent).toEqual({ id: "1", name: "Ada" });
  });

  it("lets tRPC validate input, applying transforms once", async () => {
    const client = await connect({ userId: null });

    const ok = await client.callTool({
      name: "length",
      arguments: { text: "abc" },
    });
    const invalid = await client.callTool({
      name: "length",
      arguments: { text: 1 },
    });

    expect(ok.content).toEqual([{ type: "text", text: '{"length":3}' }]);
    expect(invalid.isError).toBe(true);
  });

  it("applies a transform only to the procedure it wraps", async () => {
    const client = await connect({ userId: null });

    const shout = await client.callTool({ name: "shout", arguments: {} });
    const whisper = await client.callTool({ name: "whisper", arguments: {} });

    expect(shout.content).toEqual([{ type: "text", text: "HI" }]);
    expect(whisper.content).toEqual([{ type: "text", text: '"HI"' }]);
  });

  it("returns tRPC errors as tool errors", async () => {
    const client = await connect({ userId: null });

    const result = await client.callTool({ name: "fail", arguments: {} });

    expect(result).toMatchObject({
      isError: true,
      content: [{ type: "text", text: "Nope" }],
    });
  });
});

describe("outputSchema option", () => {
  it("keeps inherited server options", async () => {
    class Options {
      outputSchema = false;
      get instructions() {
        return "Use the tools";
      }
    }
    const client = await connect({ userId: null }, new Options());

    expect(client.getInstructions()).toBe("Use the tools");
  });

  it("advertises output schemas by default", async () => {
    const client = await connect({ userId: null });

    const { tools } = await client.listTools();

    expect(
      tools.find((tool) => tool.name === "user_rename")?.outputSchema,
    ).toMatchObject({ type: "object" });
  });

  it("omits output schemas and structured content when disabled", async () => {
    const client = await connect({ userId: null }, { outputSchema: false });

    const { tools } = await client.listTools();
    const result = await client.callTool({
      name: "user_rename",
      arguments: { id: "1", name: "Ada" },
    });

    expect(tools.every((tool) => tool.outputSchema === undefined)).toBe(true);
    expect(result.content).toEqual([
      { type: "text", text: JSON.stringify({ id: "1", name: "Ada" }) },
    ]);
    expect(result.structuredContent).toBeUndefined();
  });

  it("lets meta.mcp.outputSchema win over the option per procedure", async () => {
    const client = await connect(
      { userId: null },
      { outputSchema: false },
      overrideRouter,
    );

    const { tools } = await client.listTools();
    const result = await client.callTool({
      name: "optIn",
      arguments: { id: "1" },
    });

    expect(
      tools.find((tool) => tool.name === "plain")?.outputSchema,
    ).toBeUndefined();
    expect(
      tools.find((tool) => tool.name === "optIn")?.outputSchema,
    ).toMatchObject({ type: "object" });
    expect(result.structuredContent).toEqual({ id: "1" });
  });

  it("lets meta.mcp.outputSchema turn one tool's output schema off", async () => {
    const client = await connect({ userId: null }, undefined, overrideRouter);

    const { tools } = await client.listTools();
    const result = await client.callTool({
      name: "optOut",
      arguments: { id: "1" },
    });

    expect(
      tools.find((tool) => tool.name === "plain")?.outputSchema,
    ).toMatchObject({ type: "object" });
    expect(
      tools.find((tool) => tool.name === "optOut")?.outputSchema,
    ).toBeUndefined();
    expect(result.content).toEqual([
      { type: "text", text: JSON.stringify({ id: "1" }) },
    ]);
    expect(result.structuredContent).toBeUndefined();
  });

  it.each([
    { options: undefined, expected: ["plain", "optIn"] },
    { options: { outputSchema: false }, expected: ["optIn"] },
  ])(
    "applies to extractToolsFromProcedures with $options",
    ({ options, expected }) => {
      const tools = extractToolsFromProcedures(overrideRouter, options);

      expect(
        tools.filter((tool) => tool.outputSchema).map((tool) => tool.name),
      ).toEqual(expected);
    },
  );

  it("applies to trpcToMcpHandler", async () => {
    const handler = trpcToMcpHandler(
      overrideRouter,
      { userId: null },
      { outputSchema: false },
    );
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL("http://localhost/api/mcp"), {
        fetch: (url, init) => handler(new Request(url, init)),
      }),
    );

    const { tools } = await client.listTools();

    expect(
      tools.filter((tool) => tool.outputSchema).map((tool) => tool.name),
    ).toEqual(["optIn"]);
  });
});

describe("trpcToMcpHandler", () => {
  it("serves tools over HTTP next to tools from the callback", async () => {
    const handler = trpcToMcpHandler(appRouter, () => ({ userId: "u2" }), {
      callback: (server) => {
        server.registerTool("ping", {}, () => ({
          content: [{ type: "text", text: "pong" }],
        }));
      },
    });
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL("http://localhost/api/mcp"), {
        fetch: (url, init) => handler(new Request(url, init)),
      }),
    );

    const { tools } = await client.listTools();
    const greeting = await client.callTool({
      name: "say_hello",
      arguments: { name: "Ada" },
    });

    expect(tools.map((tool) => tool.name)).toContain("ping");
    expect(greeting.content).toEqual([
      { type: "text", text: JSON.stringify("Hello Ada from u2") },
    ]);
  });
});
