import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { Http, Json } from "../core/http.ts";
import type { Module } from "../core/module.ts";

const seriesId = z.number().int().describe("Sonarr series id");
const movieId = z.number().int().describe("Radarr movie id");
const season = z.number().int().min(0).describe("Season number, 0 for specials");
const wanted = {
  language: z.string().regex(/^[a-z]{2}(-[A-Za-z]+)?$/).optional().describe("Two-letter code such as fr. Omit for every language in the profile"),
  limit: z.number().int().min(1).max(30).default(8).describe("Results per file, best first"),
};

/** Languages that Bazarr stores under a code of its own. */
const OWN_CODES: Record<string, string> = { "pt-BR": "pb", "zh-TW": "zt", "es-MX": "ea" };

const code = (item: Json) => `S${String(item.season).padStart(2, "0")}E${String(item.episode).padStart(2, "0")}`;
const isTrue = (value: unknown) => String(value).toLowerCase() === "true";
const kind = (item: Json) => `${item.hi || isTrue(item.hearing_impaired) ? ", for the hard of hearing" : ""}${isTrue(item.forced) ? ", forced" : ""}`;

/** An episode or movie, as Bazarr knows it. */
interface Target {
  label: string;
  media: "episodes" | "movies";
  /** Fields that identify it in a download request. */
  ids: Record<string, number>;
  item: Json;
}
interface Found {
  target: Target;
  subtitle: Json;
}

export const bazarr: Module = {
  name: "bazarr",
  connection: { envPrefix: "BAZARR", apiPath: "/api", authHeaders: (apiKey) => ({ "X-API-KEY": apiKey }) },
  ping: async (http) => `Bazarr ${(await http.get("/system/status")).data.bazarr_version}`,
  instructions: `
Bazarr finds subtitles for what is in Sonarr and Radarr, and saves them next to the video. It uses the same series, episode and movie ids as they do.
To add subtitles: episode_subtitles or movie_subtitles for what exists -> search_episode_subtitles or search_movie_subtitles -> compare the release names with the video's own -> propose_download.
Timing depends on the release: prefer a subtitle whose release name has the same source (BluRay, WEB) and group as the video. A high score helps, but doesn't prove that the timing fits.
If subtitles appear too early or too late, propose_sync shifts them to match the video's sound. It can't repair a subtitle made for another cut: then choose another one.
If a file was renamed or replaced, Bazarr must be told with propose_rescan before it can find it. Bazarr only searches the languages of the series' or movie's language profile: without a profile, it finds nothing.`,

  register({ http, read, propose }) {
    // Short ids stand in for Bazarr's own, and tie each result to the file it was found for.
    const found = new Map<string, Found>();

    const getEpisodes = async (id: number, seasonNumber?: number): Promise<Json[]> => {
      const episodes: Json[] = (await http.get("/episodes", { "seriesid[]": id })).data;
      return episodes
        .filter((item) => seasonNumber === undefined || item.season === seasonNumber)
        .sort((a, b) => a.season - b.season || a.episode - b.episode);
    };
    const getMovie = async (id: number) => {
      const movie = (await http.get("/movies", { "radarrid[]": id })).data[0];
      if (!movie) throw new Error(`Bazarr has no movie ${id}. If it is new in Radarr, use propose_rescan.`);
      return movie;
    };
    const getSeries = async (id: number) => {
      const series = (await http.get("/series", { "seriesid[]": id })).data[0];
      if (!series) throw new Error(`Bazarr has no series ${id}. If it is new in Sonarr, use propose_rescan.`);
      return series;
    };

    async function episodeTargets(id: number, seasonNumber: number, numbers: number[]) {
      const [series, episodes] = await Promise.all([getSeries(id), getEpisodes(id, seasonNumber)]);
      return [...new Set(numbers)].map((number): Target => {
        const item = episodes.find((episode) => episode.episode === number);
        if (!item) throw new Error(`Bazarr has no file for ${code({ season: seasonNumber, episode: number })}. If it is new or renamed, use propose_rescan.`);
        return { label: `${series.title} ${code(item)}`, media: "episodes", ids: { seriesid: id, episodeid: item.sonarrEpisodeId }, item };
      });
    }

    async function describeProfile(profileId: number | null) {
      if (!profileId) return "NONE: Bazarr won't search until one is set in Bazarr";
      const profiles: Json[] = await http.get("/system/languages/profiles");
      const profile = profiles.find((candidate) => candidate.profileId === profileId);
      return profile ? `${profile.name}: ${profile.items.map((item: Json) => item.language).join(", ")}` : `profile ${profileId}`;
    }

    const describeSubtitles = (item: Json) => ({
      video: item.path,
      subtitles: (item.subtitles ?? []).map((subtitle: Json) => ({
        language: `${subtitle.name}${kind(subtitle)}`,
        // Without a path, the track is inside the video file.
        file: subtitle.path ?? "inside the video",
      })),
      missing: (item.missing_subtitles ?? []).map((subtitle: Json) => `${subtitle.name}${kind(subtitle)}`),
    });

    async function search(target: Target, language: string | undefined, limit: number) {
      const query = target.media === "episodes" ? { episodeid: target.ids.episodeid } : { radarrid: target.ids.radarrid };
      const all: Json[] = (await http.get(`/providers/${target.media}`, query, 180_000)).data ?? [];
      const results = all.filter((subtitle) => !language || subtitle.language.split(":")[0].toLowerCase() === language.toLowerCase());
      return {
        for: target.label,
        video: target.item.path?.split(/[\\/]/).pop(),
        original_release: target.item.sceneName ?? undefined,
        total: results.length,
        results: results.slice(0, limit).map((subtitle) => {
          const id = randomBytes(4).toString("hex");
          found.set(id, { target, subtitle });
          return {
            subtitle_id: id,
            language: `${subtitle.language}${kind(subtitle)}`,
            score: subtitle.score,
            provider: subtitle.provider,
            releases: (subtitle.release_info ?? []).slice(0, 4),
            differs_in: subtitle.dont_matches,
          };
        }),
      };
    }

    read(
      "episode_subtitles",
      "Subtitles that a season's episodes have, where they are stored, and which ones Bazarr considers missing.",
      { series_id: seriesId, season },
      async ({ series_id, season }) => {
        const [series, episodes] = await Promise.all([getSeries(series_id), getEpisodes(series_id, season)]);
        return {
          series: series.title,
          language_profile: await describeProfile(series.profileId),
          episodes: episodes.map((item) => ({ episode: code(item), title: item.title, ...describeSubtitles(item) })),
        };
      },
    );

    read("movie_subtitles", "Subtitles that a movie has, where they are stored, and which ones Bazarr considers missing.", { movie_id: movieId }, async ({ movie_id }) => {
      const movie = await getMovie(movie_id);
      return { movie: movie.title, language_profile: await describeProfile(movie.profileId), ...describeSubtitles(movie) };
    });

    read("providers", "State of the subtitle providers. A throttled one is skipped until its retry time.", {}, async () => (await http.get("/providers")).data);

    read(
      "search_episode_subtitles",
      "Search the providers for subtitles without downloading. Can take a minute per episode, so ask for a few at a time.",
      { series_id: seriesId, season, episodes: z.array(z.number().int().min(0)).min(1).max(4), ...wanted },
      async ({ series_id, season, episodes: numbers, language, limit }) => {
        const targets = await episodeTargets(series_id, season, numbers);
        const results = [];
        // One at a time: providers limit how fast they may be asked.
        for (const target of targets) {
          results.push(await search(target, language, limit).catch((error) => ({ for: target.label, error: String(error.message ?? error) })));
        }
        return results;
      },
    );

    read(
      "search_movie_subtitles",
      "Search the providers for a movie's subtitles without downloading. Can take a minute.",
      { movie_id: movieId, ...wanted },
      async ({ movie_id, language, limit }) => {
        const item = await getMovie(movie_id);
        return search({ label: item.title, media: "movies", ids: { radarrid: movie_id }, item }, language, limit);
      },
    );

    const readTarget = async (target: Target): Promise<Json> =>
      target.media === "movies" ? getMovie(target.ids.radarrid) : (await http.get("/episodes", { "episodeid[]": target.ids.episodeid })).data[0];
    const sameTrack = (existing: Json, wantedTrack: Json) =>
      existing.path && existing.code2 === (OWN_CODES[wantedTrack.language.split(":")[0]] ?? wantedTrack.language.split(":")[0]) &&
      !!existing.hi === isTrue(wantedTrack.hearing_impaired) && !!existing.forced === isTrue(wantedTrack.forced);

    propose(
      "download",
      "Download chosen subtitles and save them next to their videos. Takes several at once, for example one per episode.",
      { subtitle_ids: z.array(z.string()).min(1).max(60).describe("subtitle_id values from a search") },
      async ({ subtitle_ids }) => {
        const chosen = [...new Set(subtitle_ids)].map((id) => {
          const entry = found.get(id);
          if (!entry) throw new Error(`Unknown subtitle_id ${id}. Search again.`);
          return entry;
        });
        const slots = new Set<string>();
        const warnings: string[] = [];
        for (const { target, subtitle } of chosen) {
          const slot = JSON.stringify([target.ids, subtitle.language, subtitle.hearing_impaired, subtitle.forced]);
          if (slots.has(slot)) throw new Error(`Two subtitles of the same kind for ${target.label}: one would overwrite the other.`);
          slots.add(slot);
          const old = ((await readTarget(target))?.subtitles ?? []).find((existing: Json) => sameTrack(existing, subtitle));
          if (old) warnings.push(`REPLACES ${old.path}`);
        }
        return {
          title: `Download ${chosen.length} subtitle(s)`,
          effects: chosen.map(({ target, subtitle }) =>
            `${target.label}: ${subtitle.language}${kind(subtitle)}, score ${subtitle.score}, ${subtitle.provider}, ${subtitle.release_info?.[0] ?? "release unknown"}`),
          warnings,
          async run() {
            const failedBefore = new Set((await getJobs(http, "failed")).map((job) => job.job_id));
            const refused: string[] = [];
            for (const { target, subtitle } of chosen) {
              await http
                .form("POST", `/providers/${target.media}`, {
                  ...target.ids,
                  hi: subtitle.hearing_impaired,
                  forced: subtitle.forced,
                  original_format: subtitle.original_format,
                  provider: subtitle.provider,
                  subtitle: subtitle.subtitle,
                })
                .catch((error) => refused.push(`${target.label}: ${error.message}`));
            }
            // Bazarr answers at once and downloads later, so wait and then look at the outcome.
            const finished = await waitForDownloads(http);
            const outcome = [];
            for (const { target, subtitle } of chosen) {
              const file = ((await readTarget(target))?.subtitles ?? []).find((existing: Json) => sameTrack(existing, subtitle));
              outcome.push({ for: target.label, language: subtitle.language, ok: !!file, file: file?.path ?? null });
            }
            const failed = (await getJobs(http, "failed"))
              .filter((job) => !failedBefore.has(job.job_id))
              .map((job) => [job.job_name, job.progress_message].filter(Boolean).join(": "));
            const missing = outcome.filter((entry) => !entry.ok).length;
            const note = !finished
              ? "Bazarr is still downloading. Check episode_subtitles or movie_subtitles in a while."
              : missing || failed.length || refused.length
                ? "NOT everything was downloaded. See outcome, failed and refused."
                : "Every subtitle is in place. Refresh the item in Jellyfin to see it there.";
            return { note, outcome, failed, refused };
          },
        };
      },
    );

    /** Corrections that Bazarr has logged for a file, newest first. */
    async function syncHistory(target: Target): Promise<string[]> {
      const query = target.media === "episodes" ? { episodeid: target.ids.episodeid } : { radarrid: target.ids.radarrid };
      const history: Json[] = (await http.get(`/${target.media}/history`, { ...query, start: 0, length: -1 })).data ?? [];
      return history.filter((entry) => entry.action === 5).map((entry) => entry.description);
    }

    propose(
      "sync",
      "Fix the timing of subtitles that appear too early or too late, by comparing them with the video's sound. Takes about a minute per file. Give a movie_id, or a series_id with season and episodes.",
      {
        series_id: seriesId.optional(),
        season: season.optional(),
        episodes: z.array(z.number().int().min(0)).min(1).max(6).optional(),
        movie_id: movieId.optional(),
        language: z.string().regex(/^[a-z]{2}(-[A-Za-z]+)?$/).describe("Two-letter code of the subtitles to fix, such as fr"),
      },
      async ({ series_id, season, episodes, movie_id, language }) => {
        let targets: Target[];
        if (movie_id !== undefined && series_id === undefined) {
          const item = await getMovie(movie_id);
          targets = [{ label: item.title, media: "movies", ids: { radarrid: movie_id }, item }];
        } else if (movie_id === undefined && series_id !== undefined && season !== undefined && episodes) {
          targets = await episodeTargets(series_id, season, episodes);
        } else {
          throw new Error("Give either a movie_id, or a series_id with season and episodes.");
        }
        const files = targets.map((target) => {
          // Bazarr can't sync forced subtitles or tracks inside the video.
          const tracks = (target.item.subtitles ?? []).filter((track: Json) => track.path && !track.forced && track.code2 === (OWN_CODES[language] ?? language));
          if (tracks.length !== 1) {
            throw new Error(`${target.label} has ${tracks.length} separate ${language} subtitle files that can be synced, expected 1.`);
          }
          return { target, track: tracks[0] as Json };
        });
        return {
          title: `Sync ${files.length} subtitle(s) with their video`,
          effects: files.map(({ target, track }) => `${target.label}: ${track.name}${kind(track)}, ${track.path}`),
          warnings: ["Rewrites these files. To get the old timing back, the subtitle must be downloaded again"],
          async run() {
            const before = await Promise.all(files.map(({ target }) => syncHistory(target)));
            const refused: string[] = [];
            for (const { target, track } of files) {
              await http
                .form("PATCH", "/subtitles", {
                  action: "sync",
                  language: track.code2,
                  path: track.path,
                  type: target.media === "episodes" ? "episode" : "movie",
                  id: target.ids.episodeid ?? target.ids.radarrid,
                  hi: track.hi ? "True" : "False",
                  forced: "False",
                })
                .catch((error) => refused.push(`${target.label}: ${error.message}`));
            }
            const paths = files.map(({ track }) => track.path as string);
            const finished = await waitForJobs(http, (job) => paths.some((path) => job.job_name?.includes(path)), 300_000);
            // Bazarr calls the job completed even if it failed. Only a new history entry proves a sync.
            const outcome = await Promise.all(files.map(async ({ target }, index) => {
              const after = await syncHistory(target);
              const synced = after.length > before[index].length;
              return { for: target.label, synced, result: synced ? after[0] : "no correction logged" };
            }));
            const note = !finished
              ? "Bazarr is still syncing. Check again in a while."
              : outcome.every((entry) => entry.synced)
                ? "Every subtitle was synced. An offset near 0 means that it was already right. Watch a minute to be sure."
                : "NOT everything was synced. Bazarr found no reliable match or failed: see its log. Those files keep their timing.";
            return { note, outcome, refused };
          },
        };
      },
    );

    const one = { series_id: seriesId.optional(), movie_id: movieId.optional() };
    async function pickOne({ series_id, movie_id }: { series_id?: number; movie_id?: number }) {
      if ((series_id === undefined) === (movie_id === undefined)) throw new Error("Give either a series_id or a movie_id.");
      return series_id !== undefined
        ? { path: "/series", ids: { seriesid: series_id }, get: () => getSeries(series_id) }
        : { path: "/movies", ids: { radarrid: movie_id! }, get: () => getMovie(movie_id!) };
    }

    propose(
      "rescan",
      "Have Bazarr read a series or movie from Sonarr or Radarr again and look for its subtitle files. Needed after a rename or a new file.",
      one,
      async (args) => {
        const target = await pickOne(args);
        const title = await target.get().then((item) => item.title, () => `${args.series_id !== undefined ? "series" : "movie"} ${Object.values(target.ids)[0]}`);
        return {
          title: `Rescan ${title} in Bazarr`,
          effects: ["Update its file paths, then look for existing subtitle files. Downloads nothing by itself"],
          async run() {
            await http.form("PATCH", target.path, { ...target.ids, action: "sync" });
            await waitForJobs(http);
            await http.form("PATCH", target.path, { ...target.ids, action: "scan-disk" });
            const done = await waitForJobs(http);
            return done ? "Rescanned." : "Rescan started, Bazarr is still busy. Check again in a while.";
          },
        };
      },
    );

    propose(
      "search_missing",
      "Let Bazarr choose and download every missing subtitle of a series or movie by itself. Prefer propose_download to choose them.",
      one,
      async (args) => {
        const target = await pickOne(args);
        const item = await target.get();
        return {
          title: `Download missing subtitles for ${item.title}`,
          effects: [`Languages: ${await describeProfile(item.profileId)}`, "Bazarr picks the best match for each file above its minimum score"],
          async run() {
            await http.form("PATCH", target.path, { ...target.ids, action: "search-missing" });
            return "Search started. It runs in the background: check the subtitles in a while.";
          },
        };
      },
    );
  },
};

/** Older versions have no job list and do the work before they answer. */
const getJobs = async (http: Http, status?: string): Promise<Json[]> =>
  http.get("/system/jobs", { status }).then((answer) => answer?.data ?? [], () => []);

const waitForDownloads = (http: Http) => waitForJobs(http, (job) => /^manually download/i.test(job.job_name ?? ""));

/** Wait until no matching job is pending or running. False if that takes too long. */
async function waitForJobs(http: Http, matches: (job: Json) => boolean = () => true, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  do {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const active = (await getJobs(http)).filter((job) => ["pending", "running"].includes(job.status) && matches(job));
    if (!active.length) return true;
  } while (Date.now() < deadline);
  return false;
}
