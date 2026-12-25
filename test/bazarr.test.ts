import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Json } from "../src/core/http.ts";
import { bazarr } from "../src/modules/bazarr.ts";
import { setup } from "./helpers.ts";

/** Like the real one, it accepts a download at once and does it a moment later. */
function fakeBazarr({ breaks = false, subtitles = [] as Json[] } = {}) {
  const episode: Json = { sonarrSeriesId: 12, sonarrEpisodeId: 501, season: 2, episode: 1, title: "One", path: "/tv/S02E01.mkv", subtitles, missing_subtitles: [{ name: "French", code2: "fr" }] };
  const jobs: Json[] = [{ job_id: 1, job_name: "An older failure", status: "failed" }];
  const result = (language: string, score: number) => ({
    language, score, hearing_impaired: "False", forced: "False", original_format: "False", provider: "opensubtitles", subtitle: `cache-${language}-${score}`, release_info: ["Show.S02E01.BluRay"], dont_matches: ["release_group"],
  });
  return {
    "GET /api/series": () => ({ data: [{ title: "Show", profileId: 1 }] }),
    "GET /api/system/languages/profiles": () => [{ profileId: 1, name: "FR", items: [{ language: "fr" }] }],
    "GET /api/episodes": () => ({ data: [episode] }),
    "GET /api/providers/episodes": () => ({ data: [result("fr", 91), result("fr", 60), result("en", 95)] }),
    "GET /api/system/jobs": ({ query }: Json) => ({ data: jobs.filter((job) => !query.status || job.status === query.status) }),
    "POST /api/providers/episodes": () => {
      const job = { job_id: 2, job_name: "Manually downloading Subtitles for Show", status: "running", progress_message: "" };
      jobs.push(job);
      setTimeout(() => {
        job.status = breaks ? "failed" : "completed";
        if (breaks) job.progress_message = "Unable to save subtitles file";
        else episode.subtitles.push({ name: "French", code2: "fr", hi: false, forced: false, path: "/tv/S02E01.fr.srt" });
      }, 1200);
      return undefined;
    },
    "PATCH /api/series": () => undefined,
  };
}
const start = (t: TestContext, routes: Json) => setup(t, bazarr, routes, { mode: "client" });
const search = async (s: Json) => (await s.call("search_episode_subtitles", { series_id: 12, season: 2, episodes: [1], language: "fr" }))[0].results;

test("bazarr finds, downloads and checks a subtitle", async (t) => {
  const s = await start(t, fakeBazarr());
  const overview = await s.call("episode_subtitles", { series_id: 12, season: 2 });
  assert.equal(overview.language_profile, "FR: fr");
  assert.deepEqual(overview.episodes[0].missing, ["French"]);

  const results = await search(s);
  assert.deepEqual(results.map((r: Json) => r.score), [91, 60], "only the language asked for");
  const plan = await s.call("propose_download", { subtitle_ids: [results[0].subtitle_id] });
  assert.match(plan.summary, /Show S02E01: fr, score 91, opensubtitles, Show\.S02E01\.BluRay/);
  assert.equal(s.writes().length, 0);

  const { result } = await s.apply(plan);
  assert.deepEqual(result.outcome, [{ for: "Show S02E01", language: "fr", ok: true, file: "/tv/S02E01.fr.srt" }]);
  assert.deepEqual(s.writes()[0].body, {
    seriesid: "12", episodeid: "501", hi: "False", forced: "False", original_format: "False", provider: "opensubtitles", subtitle: "cache-fr-91",
  });
  assert.match(s.writes()[0].headers["content-type"], /form-urlencoded/);
});

test("bazarr reports a download that failed in the background", async (t) => {
  const s = await start(t, fakeBazarr({ breaks: true }));
  const { result } = await s.apply(await s.call("propose_download", { subtitle_ids: [(await search(s))[0].subtitle_id] }));
  assert.match(result.note, /NOT everything/);
  assert.deepEqual(result.failed, ["Manually downloading Subtitles for Show: Unable to save subtitles file"]);
});

test("bazarr warns before replacing a subtitle, and refuses clashes and unknown ids", async (t) => {
  const s = await start(t, fakeBazarr({ subtitles: [{ name: "French", code2: "fr", hi: false, forced: false, path: "/tv/old.fr.srt" }] }));
  const [a, b] = await search(s);
  assert.match((await s.call("propose_download", { subtitle_ids: [a.subtitle_id] })).summary, /! REPLACES \/tv\/old\.fr\.srt/);
  await assert.rejects(s.call("propose_download", { subtitle_ids: [a.subtitle_id, b.subtitle_id] }), /overwrite the other/);
  await assert.rejects(s.call("propose_download", { subtitle_ids: ["made-up"] }), /Unknown subtitle_id/);
});

test("bazarr rescans in the right order", async (t) => {
  const s = await start(t, fakeBazarr());
  await s.apply(await s.call("propose_rescan", { series_id: 12 }));
  assert.deepEqual(s.writes().map((c: Json) => c.body), [{ seriesid: "12", action: "sync" }, { seriesid: "12", action: "scan-disk" }]);
  await assert.rejects(s.call("propose_rescan", {}), /either a series_id or a movie_id/);
});

/** Calls every sync completed, as the real one does, but logs only those that worked. */
function fakeSync(works: boolean) {
  const history: Json[] = [{ action: 5, description: "French subtitles synchronization from last year" }, { action: 1, description: "downloaded" }];
  const jobs: Json[] = [];
  return {
    ...fakeBazarr({ subtitles: [
      { name: "French", code2: "fr", hi: true, forced: false, path: "/tv/S02E01.fr.hi.srt" },
      { name: "French", code2: "fr", hi: false, forced: true, path: "/tv/S02E01.fr.forced.srt" },
      { name: "English", code2: "en", hi: false, forced: false, path: null },
    ] }),
    "GET /api/system/jobs": () => ({ data: jobs }),
    "GET /api/episodes/history": () => ({ data: history }),
    "PATCH /api/subtitles": ({ body }: Json) => {
      const job = { job_id: 1, job_name: `Syncing ${body.path}`, status: "running" };
      jobs.push(job);
      setTimeout(() => {
        job.status = "completed";
        if (works) history.unshift({ action: 5, description: "French subtitles synchronization ended with an offset of 1.1 seconds" });
      }, 1200);
      return undefined;
    },
  };
}

test("bazarr syncs a subtitle and reports the correction", async (t) => {
  const s = await start(t, fakeSync(true));
  const plan = await s.call("propose_sync", { series_id: 12, season: 2, episodes: [1], language: "fr" });
  assert.match(plan.summary, /Show S02E01: French, for the hard of hearing, \/tv\/S02E01\.fr\.hi\.srt/);
  assert.match(plan.summary, /! Rewrites these files/);
  assert.equal(s.writes().length, 0);
  const { result } = await s.apply(plan);
  assert.deepEqual(s.writes().map((c: Json) => c.body), [
    { action: "sync", language: "fr", path: "/tv/S02E01.fr.hi.srt", type: "episode", id: "501", hi: "True", forced: "False" },
  ]);
  assert.deepEqual(result.outcome, [{ for: "Show S02E01", synced: true, result: "French subtitles synchronization ended with an offset of 1.1 seconds" }]);
});

test("bazarr doesn't believe a sync that was called completed but did nothing", async (t) => {
  const s = await start(t, fakeSync(false));
  const { result } = await s.apply(await s.call("propose_sync", { series_id: 12, season: 2, episodes: [1], language: "fr" }));
  assert.match(result.note, /NOT everything/);
  assert.equal(result.outcome[0].synced, false);
  await assert.rejects(s.call("propose_sync", { series_id: 12, season: 2, episodes: [1], language: "en" }), /has 0 separate en/);
  await assert.rejects(s.call("propose_sync", { series_id: 12, language: "fr" }), /either a movie_id, or a series_id/);
});
