// What Sonarr and Radarr have in common.
import { z } from "zod";
import type { Http, Json } from "./http.ts";
import type { Tools } from "./module.ts";
import type { Change } from "./plans.ts";

export const arrConnection = (envPrefix: string) => ({
  envPrefix,
  apiPath: "/api/v3",
  authHeaders: (apiKey: string) => ({ "X-Api-Key": apiKey }),
});

export const arrPing = async (http: Http) => {
  const status = await http.get("/system/status");
  return `${status.appName} ${status.version}`;
};

export const gb = (bytes: number) => `${((bytes ?? 0) / 1e9).toFixed(2)} GB`;
export const names = (list: Json[] | undefined) => (list ?? []).map((entry) => entry.name).join(", ");

export const describeFile = (file: Json) => ({
  file_id: file.id,
  path: file.path,
  size: gb(file.size),
  quality: file.quality?.quality?.name,
  tagged_languages: names(file.languages),
  release_group: file.releaseGroup,
  original_release: file.sceneName,
  added: file.dateAdded,
  // Read from the file itself, so more trustworthy than its name.
  audio_languages: file.mediaInfo?.audioLanguages,
  audio: file.mediaInfo && `${file.mediaInfo.audioCodec} ${file.mediaInfo.audioChannels}`,
  subtitles: file.mediaInfo?.subtitles,
  video: file.mediaInfo && `${file.mediaInfo.videoCodec} ${file.mediaInfo.resolution} ${file.mediaInfo.videoDynamicRangeType ?? ""}`.trim(),
  run_time: file.mediaInfo?.runTime,
});

export const describeHistory = (record: Json) => ({
  date: record.date,
  event: record.eventType,
  release: record.sourceTitle,
  quality: record.quality?.quality?.name,
  languages: names(record.languages),
  download_id: record.downloadId,
  reason: record.data?.reason ?? record.data?.message,
  imported_from: record.data?.droppedPath,
  imported_to: record.data?.importedPath,
});

/** Start a command and wait for it, up to a minute. */
export async function runCommand(http: Http, body: { name: string; [key: string]: unknown }, waitMs = 60_000) {
  let command = await http.post("/command", body);
  const deadline = Date.now() + waitMs;
  while (["queued", "started"].includes(command.status) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    command = await http.get(`/command/${command.id}`);
  }
  if (["failed", "aborted", "cancelled", "orphaned"].includes(command.status)) {
    throw new Error(`${body.name} ${command.status}: ${command.exception ?? command.message ?? "no reason given"}`.slice(0, 600));
  }
  return { command: body.name, status: command.status as string, message: command.message as string | undefined };
}

/** With renaming switched off, the apps report nothing to rename, whatever the names are. */
export async function nothingToRename(http: Http, setting: "renameEpisodes" | "renameMovies") {
  const naming = await http.get("/config/naming");
  return new Error(naming[setting]
    ? "Nothing to rename: the names already match the app's format."
    : "Can't rename: renaming is switched off in the app, under Settings > Media Management. The user has to switch it on first. That also applies to future imports.");
}

// ---- Manual import ----

export interface ImportSource {
  download_id?: string;
  folder?: string;
  library_id?: number;
}

/** Files that can be imported, with the app's own guess at what they are. */
export async function getCandidates(http: Http, source: ImportSource, idKey: "seriesId" | "movieId"): Promise<Json[]> {
  const given = [source.download_id, source.folder, source.library_id].filter((value) => value !== undefined);
  if (given.length !== 1) throw new Error("Give exactly one source: download_id, folder, or the library option.");
  // The id is only sent for the library: with it, the API ignores the folder.
  const query = source.library_id !== undefined
    ? { [idKey]: source.library_id }
    : { downloadId: source.download_id, folder: source.folder, filterExistingFiles: false };
  return http.get("/manualimport", query, 180_000);
}

export const describeCandidate = (candidate: Json) => ({
  path: candidate.path,
  size: gb(candidate.size),
  quality: candidate.quality?.quality?.name,
  languages: names(candidate.languages),
  rejections: (candidate.rejections ?? []).map((rejection: Json) => rejection.reason),
});

export const isInside = (folder: string, path: string) => {
  const normalise = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "");
  return normalise(path).startsWith(normalise(folder) + "/");
};

export const importModeSchema = z
  .enum(["auto", "move", "copy"])
  .optional()
  .describe("Default: auto for a download_id (respects seeding torrents), copy for a folder. Copy uses hardlinks if the app is set to.");

export const importModeFor = (source: ImportSource, mode?: "auto" | "move" | "copy") => mode ?? (source.folder ? "copy" : "auto");

// ---- Replacing a bad file ----

interface BadFile {
  id: number;
  path: string;
}

/**
 * Blocklist the releases that bad files came from, delete the files and search again.
 * `history` holds all records of the series or movie.
 */
export function redownloadChange(options: {
  http: Http;
  title: string;
  fileResource: "episodefile" | "moviefile";
  files: BadFile[];
  history: Json[];
  search: { name: string; [key: string]: unknown };
  warnings: string[];
}): Change {
  const { http, title, fileResource, files, history, search, warnings } = options;
  const fileIds = new Set(files.map((file) => String(file.id)));
  const filePaths = new Set(files.map((file) => file.path));
  // Re-linking a file gives it a new id and renaming a new path, so either one may match.
  const cameFrom = (record: Json) => fileIds.has(String(record.data?.fileId)) || filePaths.has(record.data?.importedPath);
  const importedFrom = new Set(
    history
      .filter((record) => record.eventType === "downloadFolderImported" && record.downloadId && cameFrom(record))
      .map((record) => record.downloadId),
  );
  // Marking any one "grabbed" record as failed blocklists its whole download.
  const grabs = new Map<string, Json>();
  for (const record of history) {
    if (record.eventType === "grabbed" && importedFrom.has(record.downloadId)) grabs.set(record.downloadId, record);
  }
  return {
    title,
    effects: [
      ...files.map((file) => `DELETE ${file.path}`),
      ...[...grabs.values()].map((grab) => `Blocklist release ${grab.sourceTitle}`),
      "Search for a replacement and download the best match",
    ],
    warnings: [
      ...warnings,
      ...(grabs.size ? [] : ["The release these files came from is not in the history, so it can't be blocklisted and could be downloaded again."]),
      "The files are gone until a replacement is downloaded. They are only recoverable if a recycle bin is set up.",
    ],
    async run() {
      // Check everything first, so that nothing is deleted if the library moved on since the plan.
      for (const file of files) {
        const current = await http.get(`/${fileResource}/${file.id}`);
        if (current?.path !== file.path) throw new Error(`Nothing was deleted: file ${file.id} is no longer ${file.path}.`);
      }
      const done: string[] = [];
      try {
        // Blocklist before deleting, so that an automatic search can't pick the same release.
        for (const grab of grabs.values()) {
          await http.post(`/history/failed/${grab.id}`);
          done.push(`blocklisted ${grab.sourceTitle}`);
        }
        for (const file of files) {
          await http.del(`/${fileResource}/${file.id}`);
          done.push(`deleted ${file.path}`);
        }
        const command = await runCommand(http, search);
        return { done, search: command, next: "Check the queue to see whether a replacement was grabbed." };
      } catch (error) {
        throw new Error(`Stopped part-way. Done so far: ${done.join("; ") || "nothing"}. Then: ${error instanceof Error ? error.message : error}`);
      }
    },
  };
}

// ---- Tools that are the same in both apps ----

export function registerArrTools({ http, read, propose }: Tools, media: "series" | "movie") {
  const describeMedia = (record: Json) =>
    media === "movie"
      ? record.movie?.title
      : record.series && `${record.series.title} S${record.seasonNumber ?? "?"}E${record.episode?.episodeNumber ?? "?"}`;

  const getQueue = async (): Promise<Json[]> => {
    const query = media === "movie"
      ? { includeUnknownMovieItems: true, includeMovie: true }
      : { includeUnknownSeriesItems: true, includeSeries: true, includeEpisode: true };
    return (await http.get("/queue", { page: 1, pageSize: 1000, ...query })).records;
  };

  read(
    "queue",
    "Current downloads, including finished ones that could not be imported, with the reason. A season pack is one entry.",
    { only_problems: z.boolean().default(false) },
    async ({ only_problems }) => {
      const downloads = new Map<string, Json>();
      for (const record of await getQueue()) {
        const key = record.downloadId ?? `queue-${record.id}`;
        const existing = downloads.get(key);
        if (existing) {
          existing.for.push(describeMedia(record));
          continue;
        }
        downloads.set(key, {
          queue_id: record.id,
          download_id: record.downloadId,
          release: record.title,
          for: [describeMedia(record) ?? "not recognised"],
          status: record.status,
          state: record.trackedDownloadState,
          health: record.trackedDownloadStatus,
          problems: [
            ...(record.errorMessage ? [record.errorMessage] : []),
            ...(record.statusMessages ?? []).map((message: Json) => `${message.title}: ${message.messages.join("; ")}`),
          ],
          output_path: record.outputPath,
          size: gb(record.size),
          left: gb(record.sizeleft),
        });
      }
      const all = [...downloads.values()];
      return only_problems ? all.filter((entry) => entry.problems.length || (entry.health && entry.health !== "ok")) : all;
    },
  );

  read("health", "The app's own health warnings, such as an unreachable indexer or a missing root folder.", {}, async () => {
    const checks: Json[] = await http.get("/health");
    return checks.map(({ type, message }) => ({ type, message }));
  });

  propose(
    "remove_from_queue",
    "Remove a download from the queue, optionally blocklisting its release.",
    {
      queue_id: z.number().int(),
      delete_download: z.boolean().default(true).describe("Also remove it, and its files, from the download client"),
      blocklist: z.boolean().default(false).describe("Never download this release again"),
      search_again: z.boolean().default(false).describe("When blocklisting, let the app look for another release"),
    },
    async ({ queue_id, delete_download, blocklist, search_again }) => {
      const queue = await getQueue();
      const item = queue.find((record) => record.id === queue_id);
      if (!item) throw new Error(`No queue item ${queue_id}. Read the queue again.`);
      const count = item.downloadId ? queue.filter((record) => record.downloadId === item.downloadId).length : 1;
      return {
        title: `Remove from queue: ${item.title}`,
        effects: [
          delete_download ? "DELETE the download and its files from the download client" : "Leave the download in the download client",
          ...(blocklist ? [`Blocklist this release${search_again ? " and search for another" : ", without searching for another"}`] : []),
        ],
        warnings: count > 1 ? [`This download covers ${count} episodes. All of them are removed.`] : [],
        async run() {
          const current = (await getQueue()).find((record) => record.id === queue_id);
          if (current?.title !== item.title) throw new Error("Nothing was removed: the queue has changed since this plan.");
          await http.del(`/queue/${queue_id}`, { removeFromClient: delete_download, blocklist, skipRedownload: !search_again });
          return "Removed from the queue.";
        },
      };
    },
  );
}

/** Release search and grab. The two go together: only a release that was just found can be grabbed. */
export function createReleases({ http, propose }: Tools) {
  // Titles come from here, so that the plan never shows a title the model made up.
  const found = new Map<string, Json>();

  propose(
    "grab_release",
    "Download one specific release found by search_releases in the last 30 minutes.",
    { release_id: z.string().describe("release_id from search_releases") },
    async ({ release_id }) => {
      const release = found.get(release_id);
      if (!release) throw new Error("Unknown release_id. Run search_releases first.");
      return {
        title: `Download ${release.title}`,
        effects: [`From ${release.indexer}, ${gb(release.size)}, ${release.quality?.quality?.name}, ${names(release.languages) || "language unknown"}`],
        warnings: (release.rejections ?? []).map((reason: string) => `Normally rejected: ${reason}`),
        async run() {
          await http.post("/release", { guid: release.guid, indexerId: release.indexerId });
          return "Sent to the download client.";
        },
      };
    },
  );

  return async (query: Record<string, number>, limit: number) => {
    const releases: Json[] = await http.get("/release", query, 180_000);
    for (const release of releases) found.set(`${release.indexerId}:${release.guid}`, release);
    return {
      total: releases.length,
      // Download links are left out on purpose: they contain indexer API keys.
      releases: releases.slice(0, limit).map((release) => ({
        release_id: `${release.indexerId}:${release.guid}`,
        title: release.title,
        indexer: release.indexer,
        size: gb(release.size),
        quality: release.quality?.quality?.name,
        languages: names(release.languages),
        seeders: release.seeders,
        age_days: release.age,
        custom_format_score: release.customFormatScore,
        rejections: release.rejections,
      })),
    };
  };
}

export function matchesTitle(item: Json, term: string) {
  const simplify = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const titles = [item.title, item.originalTitle, ...(item.alternateTitles ?? []).map((alternate: Json) => alternate.title)];
  return titles.some((title) => title && simplify(title).includes(simplify(term)));
}
