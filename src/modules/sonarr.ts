import { z } from "zod";
import {
  arrConnection, arrPing, createReleases, describeCandidate, describeFile, describeHistory, getCandidates,
  importModeFor, importModeSchema, isInside, matchesTitle, nothingToRename, redownloadChange, registerArrTools, runCommand,
} from "../core/arr.ts";
import type { Json } from "../core/http.ts";
import type { Module } from "../core/module.ts";

const code = (season: number, episode: number) => `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;
const codeOf = (episode: Json) => code(episode.seasonNumber, episode.episodeNumber);
const label = (episode: Json) => `${codeOf(episode)} "${episode.title}"`;
const seriesId = z.number().int().describe("Sonarr series id, from find_series");
const season = z.number().int().min(0).describe("Season number, 0 for specials");

export const sonarr: Module = {
  name: "sonarr",
  connection: arrConnection("SONARR"),
  ping: arrPing,
  instructions: `
Sonarr manages TV series. Its season and episode numbers follow TheTVDB, and downloads often don't: they may use absolute numbers (anime), split or merge seasons, follow another order, or be named in another language.
To fix a download that won't import: queue(only_problems) -> import_candidates(download_id) -> season_overview for the real episode list -> work out which file is which episode -> propose_import.
To fix episodes that are in the library under the wrong number: import_candidates(library_series_id) -> propose_import with library: true -> propose_rename.
Match files using titles, absolute and scene numbers, air order, file count and run time. If the evidence doesn't settle a file, leave it out and tell the user why: don't guess.`,

  register(tools) {
    const { http, read, propose } = tools;
    registerArrTools(tools, "series");
    const searchReleases = createReleases(tools);

    const getEpisodes = (id: number, seasonNumber?: number): Promise<Json[]> =>
      http.get("/episode", { seriesId: id, seasonNumber, includeEpisodeFile: true });

    function pick(episodes: Json[], wanted: { season: number; episode: number }) {
      const match = episodes.find((e) => e.seasonNumber === wanted.season && e.episodeNumber === wanted.episode);
      if (!match) throw new Error(`Sonarr has no ${code(wanted.season, wanted.episode)} for this series.`);
      return match;
    }

    /** Paths of the subtitle files in a series' folder and its season folders. */
    async function listSubtitles(folder: string): Promise<string[]> {
      const open = (path: string) => http.get("/filesystem", { path: `${path.replace(/[\\/]+$/, "")}/`, includeFiles: true });
      const top = await open(folder);
      const all = [top, ...(await Promise.all((top.directories ?? []).map((directory: Json) => open(directory.path))))];
      return all.flatMap((listing) => listing.files ?? []).map((file: Json) => file.path as string).filter((path) => /\.(srt|ass|ssa|sub|idx|vtt|sup)$/i.test(path));
    }

    read(
      "find_series",
      "Find series in the Sonarr library by title or TVDB id.",
      { title: z.string().optional(), tvdb_id: z.number().int().optional() },
      async ({ title, tvdb_id }) => {
        if (!title && !tvdb_id) throw new Error("Give a title or a tvdb_id.");
        const all: Json[] = await http.get("/series", { tvdbId: tvdb_id });
        return all.filter((item) => !title || matchesTitle(item, title)).slice(0, 20).map((item) => ({
          series_id: item.id,
          title: item.title,
          year: item.year,
          tvdb_id: item.tvdbId,
          type: item.seriesType,
          monitored: item.monitored,
          path: item.path,
          other_titles: (item.alternateTitles ?? []).slice(0, 15).map((alternate: Json) =>
            alternate.sceneSeasonNumber > 0 ? `${alternate.title} (scene season ${alternate.sceneSeasonNumber})` : alternate.title),
          seasons: (item.seasons ?? []).map((s: Json) =>
            `S${s.seasonNumber}: ${s.statistics?.episodeFileCount ?? 0}/${s.statistics?.totalEpisodeCount ?? 0} files${s.monitored ? "" : ", not monitored"}`),
        }));
      },
    );

    read(
      "season_overview",
      "Every episode of a season with its numbers, title, air date and the file Sonarr has for it, including the languages and run time found in the file.",
      { series_id: seriesId, season },
      async ({ series_id, season }) =>
        (await getEpisodes(series_id, season)).map((episode) => ({
          episode: codeOf(episode),
          title: episode.title,
          absolute_number: episode.absoluteEpisodeNumber,
          scene_number: episode.sceneEpisodeNumber && code(episode.sceneSeasonNumber ?? episode.seasonNumber, episode.sceneEpisodeNumber),
          air_date: episode.airDate,
          expected_minutes: episode.runtime,
          monitored: episode.monitored,
          file: episode.hasFile && episode.episodeFile ? describeFile(episode.episodeFile) : null,
        })),
    );

    read(
      "history",
      "What happened to a season: grabs, imports, failures, deletions. Newest first.",
      { series_id: seriesId, season: season.optional(), limit: z.number().int().min(1).max(200).default(40) },
      async ({ series_id, season, limit }) => {
        const records: Json[] = await http.get("/history/series", { seriesId: series_id, seasonNumber: season, includeEpisode: true });
        return records
          .sort((a, b) => String(b.date).localeCompare(String(a.date)))
          .slice(0, limit)
          .map((record) => ({ episode: record.episode && codeOf(record.episode), ...describeHistory(record) }));
      },
    );

    read(
      "parse_name",
      "How Sonarr understands a release or file name: which series, season and episodes. Useful to see why a match failed.",
      { name: z.string() },
      async ({ name }) => {
        const result = await http.get("/parse", { title: name });
        const info = result?.parsedEpisodeInfo;
        return {
          parsed_title: info?.seriesTitle ?? null,
          season: info?.seasonNumber,
          episodes: info?.episodeNumbers,
          absolute_episodes: info?.absoluteEpisodeNumbers,
          full_season: info?.fullSeason,
          matched_series: result?.series ? { series_id: result.series.id, title: result.series.title } : null,
          matched_episodes: (result?.episodes ?? []).map(label),
        };
      },
    );

    read(
      "import_candidates",
      "List video files with Sonarr's guess for each and why it refuses them. Give one source: a download from the queue, a folder as Sonarr sees it, or a series to list its library files, including ones not linked to an episode.",
      { download_id: z.string().optional(), folder: z.string().optional(), library_series_id: z.number().int().optional() },
      async ({ download_id, folder, library_series_id }) =>
        (await getCandidates(http, { download_id, folder, library_id: library_series_id }, "seriesId")).map((candidate) => ({
          ...describeCandidate(candidate),
          guessed_series: candidate.series?.title ?? null,
          guessed_episodes: (candidate.episodes ?? []).map(label),
        })),
    );

    read(
      "search_releases",
      "Search the indexers for a season or one episode without downloading. Can take a minute or more.",
      { series_id: seriesId, season, episode: z.number().int().optional(), limit: z.number().int().min(1).max(100).default(25) },
      async ({ series_id, season, episode, limit }) => {
        if (episode === undefined) return searchReleases({ seriesId: series_id, seasonNumber: season }, limit);
        return searchReleases({ episodeId: pick(await getEpisodes(series_id, season), { season, episode }).id }, limit);
      },
    );

    propose(
      "import",
      "Import files as the episodes you say they are, whatever their names. Also corrects library files linked to the wrong episode.",
      {
        series_id: seriesId,
        download_id: z.string().optional().describe("Source: a download from the queue"),
        folder: z.string().optional().describe("Source: a folder as Sonarr sees it"),
        library: z.boolean().default(false).describe("Source: files already in this series' folder"),
        files: z.array(z.object({
          path: z.string().describe("Exact path from import_candidates"),
          episodes: z.array(z.object({ season, episode: z.number().int().min(0) })).min(1).describe("More than one if the file holds several episodes"),
        })).min(1),
        import_mode: importModeSchema,
      },
      async ({ series_id, download_id, folder, library, files, import_mode }) => {
        const source = { download_id, folder, library_id: library ? series_id : undefined };
        const mode = importModeFor(source, import_mode);
        const [series, episodes, candidates] = await Promise.all([
          http.get(`/series/${series_id}`), getEpisodes(series_id), getCandidates(http, source, "seriesId"),
        ]);

        const taken = new Map<number, string>();
        const paths = new Set<string>();
        const mapped = files.map((file) => {
          const candidate = candidates.find((c) => c.path === file.path);
          if (!candidate) throw new Error(`Not among the source's import candidates: ${file.path}`);
          if (paths.has(file.path)) throw new Error(`Listed twice: ${file.path}`);
          paths.add(file.path);
          const targets = file.episodes.map((wanted) => pick(episodes, wanted));
          for (const target of targets) {
            if (taken.has(target.id)) throw new Error(`${codeOf(target)} is given to two files: ${taken.get(target.id)} and ${file.path}`);
            taken.set(target.id, file.path);
          }
          return { candidate, targets, inLibrary: isInside(series.path, file.path) };
        });

        // Let Sonarr judge our choice: fills in quality and languages, and returns its objections.
        const judged: Json[] = await http.post("/manualimport", mapped.map(({ candidate, targets, inLibrary }) => ({
          id: candidate.id,
          path: candidate.path,
          seriesId: series_id,
          seasonNumber: targets[0].seasonNumber,
          episodeIds: targets.map((target) => target.id),
          quality: candidate.quality,
          languages: candidate.languages ?? [],
          releaseGroup: candidate.releaseGroup,
          downloadId: inLibrary ? undefined : download_id,
          indexerFlags: candidate.indexerFlags ?? 0,
          releaseType: candidate.releaseType,
        })));

        const effects: string[] = [];
        const warnings: string[] = [];
        const affectedFiles = new Set<string>();
        for (const { candidate, targets, inLibrary } of mapped) {
          effects.push(`${candidate.relativePath || candidate.path} -> ${targets.map(label).join(" + ")}`);
          if (inLibrary) affectedFiles.add(candidate.path);
          const old = new Set<string>(targets.map((t) => t.episodeFile?.path).filter((path) => path && path !== candidate.path));
          for (const path of old) {
            affectedFiles.add(path);
            if (!inLibrary) warnings.push(`REPLACES the current file ${path}`);
            else if (!paths.has(path)) warnings.push(`${path} stays on disk but is no longer linked to ${targets.map(codeOf).join(", ")}`);
          }
          const verdict = judged.find((item) => item.path === candidate.path);
          for (const rejection of verdict?.rejections ?? []) warnings.push(`Sonarr objects to ${targets.map(codeOf).join(", ")}: ${rejection.reason}`);
        }
        const orphaned = episodes.filter((e) => e.episodeFile && affectedFiles.has(e.episodeFile.path) && !taken.has(e.id));
        if (orphaned.length) warnings.push(`Left without a file: ${orphaned.map(label).join(", ")}`);
        if (mapped.some((entry) => !entry.inLibrary)) {
          effects.push({
            auto: "Files are moved or copied as Sonarr does for normal downloads",
            copy: "Files are copied or hardlinked, originals stay",
            move: "Files are MOVED out of their current folder",
          }[mode]);
        }
        const skipped = candidates.filter((c) => !paths.has(c.path));
        if (!library && skipped.length) warnings.push(`Not imported: ${skipped.map((c) => c.relativePath || c.path).join(", ")}`);

        return {
          title: `Import ${files.length} file(s) into ${series.title}`,
          effects,
          warnings,
          async run() {
            const now = await getEpisodes(series_id);
            const fileOf = (list: Json[], id: number) => list.find((e) => e.id === id)?.episodeFile;
            for (const id of taken.keys()) {
              if (fileOf(now, id)?.path !== fileOf(episodes, id)?.path) throw new Error("Nothing was imported: the library has changed since this plan.");
            }
            const command = await runCommand(http, {
              name: "ManualImport",
              importMode: mode,
              files: mapped.map(({ candidate, targets, inLibrary }) => {
                const verdict = judged.find((item) => item.path === candidate.path) ?? {};
                return {
                  path: candidate.path,
                  folderName: candidate.folderName,
                  seriesId: series_id,
                  episodeIds: targets.map((target) => target.id),
                  quality: verdict.quality ?? candidate.quality,
                  languages: verdict.languages ?? candidate.languages,
                  releaseGroup: verdict.releaseGroup ?? candidate.releaseGroup,
                  indexerFlags: verdict.indexerFlags ?? candidate.indexerFlags ?? 0,
                  releaseType: verdict.releaseType ?? candidate.releaseType,
                  // Without a download id, a library file is re-linked in place instead of imported again.
                  downloadId: inLibrary ? undefined : download_id,
                };
              }),
            });
            // Sonarr reports "completed" even when single files failed, so look at the outcome.
            const after = await getEpisodes(series_id);
            const outcome = mapped.flatMap(({ candidate, targets, inLibrary }) => targets.map((target) => {
              const file = fileOf(after, target.id);
              const ok = inLibrary ? file?.path === candidate.path : !!file && file.id !== target.episodeFile?.id;
              return { episode: codeOf(target), ok, file: file?.path ?? null };
            }));
            const failed = outcome.filter((entry) => !entry.ok).length;
            const note = !failed
              ? "Every episode is linked to its file."
              : command.status === "completed"
                ? `${failed} episode(s) were NOT imported. Sonarr's log has the reason.`
                : `Sonarr is still working, ${failed} episode(s) not done yet. Check season_overview in a while.`;
            return { note, command, outcome };
          },
        };
      },
    );

    propose(
      "rename",
      "Rename a season's files on disk to Sonarr's naming format. Do this after correcting library files.",
      { series_id: seriesId, season },
      async ({ series_id, season }) => {
        const [series, renames]: [Json, Json[]] = await Promise.all([
          http.get(`/series/${series_id}`), http.get("/rename", { seriesId: series_id, seasonNumber: season }),
        ]);
        if (!renames.length) throw await nothingToRename(http, "renameEpisodes");
        const subtitles = await listSubtitles(series.path).catch(() => null);
        return {
          title: `Rename ${renames.length} file(s)`,
          effects: renames.map((rename) => `${rename.existingPath} -> ${rename.newPath}`),
          warnings: subtitles?.length === 0 ? [] : [
            `${subtitles ? `This series has ${subtitles.length} separate subtitle file(s)` : "Subtitle files could not be listed"}. Sonarr renames those of ALL seasons along, and can attach them to the wrong episode or drop their language`,
          ],
          async run() {
            const command = await runCommand(http, { name: "RenameFiles", seriesId: series_id, files: renames.map((rename) => rename.episodeFileId) });
            const after = subtitles && (await listSubtitles(series.path).catch(() => null));
            if (!subtitles || !after) return { ...command, subtitles: "Not checked: the files could not be listed." };
            const gone = subtitles.filter((path) => !after.includes(path));
            const appeared = after.filter((path) => !subtitles.includes(path));
            return {
              ...command,
              subtitles: gone.length || appeared.length
                ? { note: "Sonarr changed these subtitle files. Check that each still belongs to its episode and names its language.", gone, new: appeared }
                : "No subtitle file changed. Ones named after the old video names no longer match.",
            };
          },
        };
      },
    );

    propose(
      "redownload",
      "Replace bad files (wrong language, corrupt, wrong content): blocklist their release, delete them and search again. Look at search_releases first, to know that something better exists.",
      { series_id: seriesId, season, episodes: z.array(z.number().int()).min(1) },
      async ({ series_id, season, episodes: wanted }) => {
        const [series, all, history] = await Promise.all([
          http.get(`/series/${series_id}`), getEpisodes(series_id), http.get("/history/series", { seriesId: series_id }),
        ]);
        const targets = wanted.map((episode) => pick(all, { season, episode }));
        const missing = targets.filter((target) => !target.episodeFile);
        if (missing.length) throw new Error(`No file to replace for ${missing.map(codeOf).join(", ")}. Use propose_search.`);
        const files = new Map<number, Json>(targets.map((target) => [target.episodeFile.id, target.episodeFile]));
        // A file can hold more episodes than the ones asked for.
        const affected = all.filter((e) => e.episodeFile && files.has(e.episodeFile.id));
        const extra = affected.filter((e) => !targets.includes(e));
        return redownloadChange({
          http,
          title: `Replace ${series.title} ${affected.map(codeOf).join(", ")}`,
          fileResource: "episodefile",
          files: [...files.values()],
          history,
          search: { name: "EpisodeSearch", episodeIds: affected.map((e) => e.id) },
          warnings: extra.length ? [`The same files also hold ${extra.map(label).join(", ")}`] : [],
        });
      },
    );

    propose(
      "search",
      "Have Sonarr search for a season or episodes and download the best match.",
      { series_id: seriesId, season, episodes: z.array(z.number().int()).optional().describe("Omit for the whole season") },
      async ({ series_id, season, episodes }) => {
        const [series, all] = await Promise.all([http.get(`/series/${series_id}`), getEpisodes(series_id, season)]);
        const targets = episodes?.map((episode) => pick(all, { season, episode }));
        return {
          title: `Search and download ${series.title} season ${season}`,
          effects: [targets ? targets.map(label).join(", ") : "All monitored episodes that are missing or upgradable"],
          run: () => runCommand(http, targets
            ? { name: "EpisodeSearch", episodeIds: targets.map((target) => target.id) }
            : { name: "SeasonSearch", seriesId: series_id, seasonNumber: season }),
        };
      },
    );

    propose(
      "refresh",
      "Reload a series' episode list from TheTVDB and rescan its folder. Helps when episodes are missing or numbers look outdated.",
      { series_id: seriesId },
      async ({ series_id }) => {
        const series = await http.get(`/series/${series_id}`);
        return {
          title: `Refresh ${series.title}`,
          effects: [`Update its episode list and rescan ${series.path}`],
          // seriesIds is the current name, seriesId the one older versions know.
          run: () => runCommand(http, { name: "RefreshSeries", seriesIds: [series_id], seriesId: series_id }),
        };
      },
    );
  },
};
