// Checks that every configured service answers: npm run check
import { createHttp } from "./core/http.ts";
import { loadEnv, modules } from "./modules/index.ts";

loadEnv();
const results = await Promise.all(
  modules.map(async (module) => {
    try {
      return { ok: true, line: `ok    ${module.name}: ${await module.ping(createHttp(module.connection, process.env))}` };
    } catch (error) {
      return { ok: false, line: `FAIL  ${module.name}: ${error instanceof Error ? error.message : error}` };
    }
  }),
);
for (const { line } of results) console.log(line);
process.exitCode = results.every((result) => result.ok) ? 0 : 1;
