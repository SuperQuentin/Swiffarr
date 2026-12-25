// Runs one module as an MCP server over stdio: node src/index.ts <module>
import { join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer } from "./core/module.ts";
import { loadEnv, modules, root } from "./modules/index.ts";

const name = process.argv[2] ?? "";
const module = modules.find((candidate) => candidate.name === name);
if (!module) {
  console.error(`Usage: node src/index.ts <${modules.map((m) => m.name).join("|")}>`);
  process.exit(1);
}
loadEnv();
await createServer(module, { env: process.env, logDir: join(root, "logs") }).connect(new StdioServerTransport());
