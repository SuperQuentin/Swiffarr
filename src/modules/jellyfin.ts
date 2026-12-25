import { z } from "zod";
import type { Json } from "../core/http.ts";
import type { Module } from "../core/module.ts";

const FIELDS = "Path,ProviderIds,MediaStreams,DateCreated";
const itemId = z.string().regex(/^[0-9a-fA-F-]{32,36}$/).describe("Jellyfin item id, from find_items or a Seerr issue");

function describe(item: Json) {
  const streams = (type: string) => (item.MediaStreams ?? [])
    .filter((stream: Json) => stream.Type === type)
    .map((stream: Json) => `${stream.Language ?? "no language"}: ${stream.DisplayTitle ?? stream.Codec}${stream.IsExternal ? " (external file)" : ""}`);
  return {
    item_id: item.Id,
    type: item.Type,
    name: item.Name,
    series: item.SeriesName,
    season: item.ParentIndexNumber,
    episode: item.IndexNumber,
    // Set when one file holds several episodes
    last_episode: item.IndexNumberEnd,
    year: item.ProductionYear,
    path: item.Path,
    missing: item.LocationType === "Virtual" || undefined,
    minutes: item.RunTimeTicks && Math.round(item.RunTimeTicks / 600_000_000),
    added: item.DateCreated,
    provider_ids: item.ProviderIds,
    ...(item.MediaStreams?.length ? { video: streams("Video"), audio: streams("Audio"), subtitles: streams("Subtitle") } : {}),
  };
}

export const jellyfin: Module = {
  name: "jellyfin",
  connection: {
    envPrefix: "JELLYFIN",
    apiPath: "",
    authHeaders: (apiKey) => ({ Authorization: `MediaBrowser Token="${encodeURIComponent(apiKey)}"` }),
  },
  ping: async (http) => `Jellyfin ${(await http.get("/System/Info")).Version}`,
  instructions: `
Jellyfin is what people watch from, so it shows what they really see. Use it to compare its episodes, audio and subtitle tracks with what Sonarr or Radarr believe, and to check a fix.
Jellyfin takes episode numbers from file names: if a file is wrong in Sonarr, fix and rename it there first, then refresh here.`,

  register({ http, read, propose }) {
    async function getItem(id: string) {
      const item = (await http.get("/Items", { ids: id, fields: FIELDS })).Items?.[0];
      if (!item) throw new Error(`Jellyfin has no item ${id}.`);
      return item;
    }

    read(
      "find_items",
      "Find movies, series or episodes by title.",
      {
        title: z.string(),
        type: z.enum(["Movie", "Series", "Episode"]).optional(),
        limit: z.number().int().min(1).max(50).default(15),
      },
      async ({ title, type, limit }) => {
        const page = await http.get("/Items", {
          searchTerm: title, includeItemTypes: type ?? "Movie,Series,Episode", recursive: true, fields: "Path,ProviderIds,DateCreated", limit,
        });
        return page.Items.map(describe);
      },
    );

    read("get_item", "One item with its file path and its video, audio and subtitle tracks.", { item_id: itemId }, async ({ item_id }) =>
      describe(await getItem(item_id)));

    read(
      "list_episodes",
      "Episodes of a series as Jellyfin shows them, with file paths and tracks.",
      { series_item_id: itemId, season: z.number().int().min(0).optional().describe("0 for specials. Omit for all seasons") },
      async ({ series_item_id, season }) =>
        (await http.get(`/Shows/${series_item_id}/Episodes`, { season, fields: FIELDS })).Items.map(describe),
    );

    read("list_libraries", "Jellyfin's libraries and their folders.", {}, async () =>
      (await http.get("/Library/VirtualFolders")).map((library: Json) => ({
        name: library.Name, type: library.CollectionType, folders: library.Locations,
      })));

    propose(
      "refresh_item",
      "Reload an item after its files changed.",
      {
        item_id: itemId,
        replace_metadata: z.boolean().default(false).describe("Also discard and download its metadata again, for wrong titles or descriptions"),
      },
      async ({ item_id, replace_metadata }) => {
        const item = await getItem(item_id);
        return {
          title: `Refresh ${item.SeriesName ? `${item.SeriesName} - ` : ""}${item.Name} in Jellyfin`,
          effects: [replace_metadata ? "Rescan its files and REPLACE its metadata, including manual edits" : "Rescan its files and fill in missing metadata"],
          async run() {
            const mode = replace_metadata ? "FullRefresh" : "Default";
            await http.post(`/Items/${item_id}/Refresh`, undefined, {
              metadataRefreshMode: mode, imageRefreshMode: "Default", replaceAllMetadata: replace_metadata, replaceAllImages: false,
            });
            return "Refresh queued. Jellyfin does it in the background, so check the item in a while.";
          },
        };
      },
    );

    propose("scan_libraries", "Scan all libraries for new, changed and removed files.", {}, async () => ({
      title: "Scan all Jellyfin libraries",
      effects: ["Look for new, changed and removed files. Can take a while on a large library"],
      async run() {
        await http.post("/Library/Refresh");
        return "Scan started. Jellyfin does it in the background.";
      },
    }));
  },
};
