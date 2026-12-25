# Swiffarr

MCP servers that let an AI look into your media library, find out why something is wrong, and fix it once you agree.

There is one server per service. They share the code in `src/core`.

| Server | Reads | Can propose |
|---|---|---|
| `sonarr` | series, seasons, files, queue, history, import candidates, releases | import, rename, redownload, search, grab, remove from queue, refresh |
| `radarr` | movies, files, queue, history, import candidates, releases | the same, for movies |
| `seerr` | issues, requests | comment on, resolve or reopen an issue, retry a request |
| `bazarr` | subtitles on file, missing ones, search results, providers | download subtitles, fix their timing, rescan, search for missing ones |
| `jellyfin` | items, episodes, tracks, libraries | refresh an item, scan libraries |

## Set up

Needs Node 24 or later. There is no build step.

1. `npm install`
2. Copy `.env.example` to `.env` and fill in the addresses and API keys.
3. `npm run check` tells you whether each service answers.
4. Open this folder in Claude Code and accept the five project MCP servers.

Then use `/fix-issue` to see what needs attention, `/fix-issue 12` for a Seerr issue, or `/fix-issue season 2 of ... won't import`.

## Approval

No tool changes anything directly. A `propose_*` tool returns a plan that lists the exact effects, and `apply_plan` carries it out. A plan works once, expires after an hour, and must be passed back with its full text, so that the approval prompt shows what will really happen. Deletions and imports are refused if the files changed since the plan was made.

`SWIFFARR_APPROVAL` decides who asks you:

- `elicit`, the default: Swiffarr asks through the MCP client, and refuses if the client doesn't support that.
- `client`: the client asks. `.mcp.json` uses this for Claude Code, which always prompts for `apply_plan`: the servers mark that tool as needing a person, and `.claude/settings.json` has `ask` rules for it as a second safeguard. **Don't use `client` with an app that can run tools without asking.** There, nothing but the AI's instructions would stand between a plan and your library.

Applied changes are recorded in `logs/changes.jsonl`.

## Use it in another MCP client

Run `node /path/to/Swiffarr/src/index.ts sonarr` as a stdio server, once per service. Leave `SWIFFARR_APPROVAL` unset.

## Good to know

- Set up a recycle bin in Sonarr and Radarr (Settings > Media Management). Without one, replaced and deleted files are gone for good.
- Paths are the ones Sonarr and Radarr see, for example inside their Docker container.
- One Sonarr and one Radarr are supported. Seerr issues also show the id for a separate 4K server, but Swiffarr doesn't connect to it.

## Develop

`npm test` runs the tests against fake services. `npm run typecheck` checks the types.

To add a service, write a `Module` in `src/modules`, and list it in `src/modules/index.ts`, `.mcp.json` and the `ask` rules.

## License

[MIT](LICENSE)
