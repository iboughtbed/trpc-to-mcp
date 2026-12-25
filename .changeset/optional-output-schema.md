---
"trpc-to-mcp": minor
---

Add an `outputSchema` option to `registerTrpcTools`, `createMcpServer`, `trpcToMcpHandler`, and `extractToolsFromProcedures`. Pass `{ outputSchema: false }` to register tools without an advertised `outputSchema` and return only `content`, without `structuredContent`, which keeps large output schemas out of `tools/list`. `meta.mcp.outputSchema` overrides the option per procedure. The default is unchanged. Thanks to @dennisofficial for the contribution!
