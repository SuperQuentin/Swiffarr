import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { modules } from "../src/modules/index.ts";
import { jellyfin } from "../src/modules/jellyfin.ts";
import { setup } from "./helpers.ts";

const routes = { "POST /Library/Refresh": () => undefined };

test("the user is asked, and a yes applies the plan once", async (t) => {
  const s = await setup(t, jellyfin, routes, { approve: true });
  const plan = await s.call("propose_scan_libraries");
  await s.apply(plan);
  assert.match(s.prompts[0], /Scan all Jellyfin libraries/);
  assert.equal(s.writes().length, 1);
  await assert.rejects(s.apply(plan), /already applied/);
  assert.equal(s.writes().length, 1);
});

test("a no changes nothing", async (t) => {
  const s = await setup(t, jellyfin, routes, { approve: false });
  await assert.rejects(s.apply(await s.call("propose_scan_libraries")), /did not approve/);
  assert.equal(s.writes().length, 0);
});

test("a client that can't ask is refused by default", async (t) => {
  const s = await setup(t, jellyfin, routes);
  await assert.rejects(s.apply(await s.call("propose_scan_libraries")), /can't show Swiffarr's approval prompt/);
  assert.equal(s.writes().length, 0);
});

test("a summary that differs from the plan is refused", async (t) => {
  const s = await setup(t, jellyfin, routes, { mode: "client" });
  const plan = await s.call("propose_scan_libraries");
  await assert.rejects(s.apply({ ...plan, summary: "Something harmless" }), /copied exactly/);
  assert.equal(s.writes().length, 0);
  await s.apply(plan);
  assert.equal(s.writes().length, 1);
});

test("redirects are not followed, so the API key stays put", async (t) => {
  const s = await setup(t, jellyfin, { "GET /Library/VirtualFolders": () => ({ redirect: "http://elsewhere.example/login" }) });
  await assert.rejects(s.call("list_libraries"), /Set JELLYFIN_URL to the final address/);
});

for (const module of modules) {
  test(`${module.name} starts over stdio, with one tool that can change things`, async (t) => {
    const client = new Client({ name: "test", version: "1" });
    t.after(() => client.close());
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL("../src/index.ts", import.meta.url)), module.name] }));
    const { tools } = await client.listTools();
    assert.deepEqual(tools.filter((tool) => !tool.annotations?.readOnlyHint).map((tool) => tool.name), ["apply_plan"]);
    assert.deepEqual(tools.filter((tool) => tool._meta?.["anthropic/requiresUserInteraction"] === true).map((tool) => tool.name), ["apply_plan"]);
    assert.ok(tools.length > 5);
  });
}
