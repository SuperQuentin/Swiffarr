import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { bazarr } from "./bazarr.ts";
import { jellyfin } from "./jellyfin.ts";
import { radarr } from "./radarr.ts";
import { seerr } from "./seerr.ts";
import { sonarr } from "./sonarr.ts";

export const modules = [sonarr, radarr, seerr, jellyfin, bazarr];
export const root = fileURLToPath(new URL("../../", import.meta.url));

export function loadEnv() {
  const file = `${root}.env`;
  if (existsSync(file)) process.loadEnvFile(file);
}
