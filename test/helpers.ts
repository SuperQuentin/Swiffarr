import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Json } from "../src/core/http.ts";
import { createServer, type Module } from "../src/core/module.ts";

export const KEY = "secret-test-key";
export interface Call { method: string; path: string; query: Record<string, string>; body: Json; headers: Json }
/** Keys look like "GET /api/v3/series/1". A handler returning undefined sends an empty reply. */
export type Routes = Record<string, (call: Call) => Json>;

/** A fake service, plus an MCP client connected to the module under test. */
export async function setup(t: TestContext, module: Module, routes: Routes, options: { approve?: boolean; mode?: string } = {}) {
  const calls: Call[] = [];
  const service = createHttpServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const url = new URL(req.url!, "http://localhost");
    const call: Call = {
      method: req.method!, path: url.pathname, query: Object.fromEntries(url.searchParams),
      body: !text ? undefined : req.headers["content-type"]?.includes("json") ? JSON.parse(text) : Object.fromEntries(new URLSearchParams(text)), headers: req.headers,
    };
    calls.push(call);
    const route = routes[`${call.method} ${call.path}`];
    if (!route) return res.writeHead(404).end(`no route ${call.method} ${call.path}`);
    const result = route(call);
    if (result?.redirect) return res.writeHead(302, { location: result.redirect }).end();
    res.end(result === undefined ? "" : JSON.stringify(result));
  });
  await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));

  const prompts: string[] = [];
  const client = new Client({ name: "test", version: "1" }, { capabilities: options.approve === undefined ? {} : { elicitation: {} } });
  if (options.approve !== undefined) {
    client.setRequestHandler(ElicitRequestSchema, async (request) => {
      prompts.push(request.params.message);
      return options.approve ? { action: "accept" as const, content: {} } : { action: "decline" as const };
    });
  }
  const { envPrefix } = module.connection;
  const server = createServer(module, {
    env: {
      [`${envPrefix}_URL`]: `http://127.0.0.1:${(service.address() as AddressInfo).port}/`,
      [`${envPrefix}_API_KEY`]: KEY,
      SWIFFARR_APPROVAL: options.mode,
    },
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  t.after(async () => {
    await client.close();
    service.closeAllConnections();
    service.close();
  });

  async function call(name: string, args: object = {}): Promise<Json> {
    const result: Json = await client.callTool({ name, arguments: args as Record<string, unknown> });
    const text = result.content[0].text;
    if (text.includes(KEY)) throw new Error(`API key leaked by ${name}`);
    if (result.isError) throw new Error(text);
    return JSON.parse(text);
  }
  const apply = (plan: Json) => call("apply_plan", { plan_id: plan.plan_id, summary: plan.summary });
  const writes = () => calls.filter((c) => c.method !== "GET" && c.path !== "/api/v3/manualimport");
  return { call, apply, calls, writes, prompts, client };
}
