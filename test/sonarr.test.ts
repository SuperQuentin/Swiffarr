import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Json } from "../src/core/http.ts";
import { sonarr } from "../src/modules/sonarr.ts";
import { setup, type Call } from "./helpers.ts";

const quality = { quality: { id: 3, name: "WEBDL-1080p" } };

/** A small working Sonarr: imports, deletions and history really change its state. */
function fakeSonarr() {
  const file = (id: number, path: string) => ({ id, path, size: 1e9, quality, languages: [{ id: 1, name: "English" }] });
  const files = new Map<number, Json>([[11, file(11, "/tv/Show/S1/one.mkv")], [12, file(12, "/tv/Show/S1/two.mkv")]]);
  const episodes: Json[] = [1, 2, 3, 4].map((n) => ({
    id: 100 + n, seriesId: 1, seasonNumber: 1, episodeNumber: n, title: `Title ${n}`, episodeFileId: n <= 2 ? 10 + n : 0,
  }));
  const state = {
    failImports: false,
    files,
    download: [
      { id: 1, path: "/dl/pack/Show 27.mkv", relativePath: "Show 27.mkv", size: 1e9, quality, languages: [], rejections: [{ reason: "Unknown episode" }] },
      { id: 2, path: "/dl/pack/Show 28.mkv", relativePath: "Show 28.mkv", size: 1e9, quality, languages: [], rejections: [] },
    ] as Json[],
    history: [
      { id: 50, episodeId: 101, eventType: "grabbed", downloadId: "OLD", sourceTitle: "Show.S01E01.BAD", date: "2026-01-01", data: {} },
      { id: 51, episodeId: 101, eventType: "downloadFolderImported", downloadId: "OLD", sourceTitle: "x", date: "2026-01-02", data: { fileId: "11" } },
      { id: 52, episodeId: 102, eventType: "grabbed", downloadId: "GOOD", sourceTitle: "Show.S01E02.GOOD", date: "2026-01-01", data: {} },
    ] as Json[],
  };
  let nextFile = 90;
  const routes: Record<string, (call: Call) => Json> = {
    "GET /api/v3/series/1": () => ({ id: 1, title: "Show", path: "/tv/Show" }),
    "GET /api/v3/episode": () => episodes.map((e) => ({ ...e, hasFile: files.has(e.episodeFileId), episodeFile: files.get(e.episodeFileId) })),
    "GET /api/v3/manualimport": ({ query }) =>
      query.seriesId ? [...files.values()].map((f) => ({ ...f, relativePath: f.path.slice(9) })) : state.download,
    "POST /api/v3/manualimport": ({ body }) => body.map((item: Json) => ({ ...item, languages: [{ id: 2, name: "French" }], rejections: [] })),
    "POST /api/v3/command": ({ body }) => {
      if (body.name === "ManualImport" && !state.failImports) {
        for (const item of body.files) {
          for (const [id, f] of files) if (f.path === item.path) {
            files.delete(id);
            for (const e of episodes) if (e.episodeFileId === id) e.episodeFileId = 0;
          }
          const id = nextFile++;
          files.set(id, file(id, item.path.startsWith("/tv") ? item.path : `/tv/Show/S1/new-${id}.mkv`));
          for (const e of episodes) if (item.episodeIds.includes(e.id)) e.episodeFileId = id;
        }
      }
      return { id: 1, status: "completed" };
    },
    "GET /api/v3/history/series": () => state.history,
    "POST /api/v3/history/failed/50": () => undefined,
    "GET /api/v3/episodefile/11": () => files.get(11),
    "DELETE /api/v3/episodefile/11": () => void files.delete(11),
  };
  return { state, routes };
}

const start = (t: TestContext, fake = fakeSonarr()) => setup(t, sonarr, fake.routes, { mode: "client" });
const pack = {
  series_id: 1,
  download_id: "ABC",
  files: [
    { path: "/dl/pack/Show 27.mkv", episodes: [{ season: 1, episode: 3 }] },
    { path: "/dl/pack/Show 28.mkv", episodes: [{ season: 1, episode: 4 }] },
  ],
};

test("imports badly named files as the chosen episodes", async (t) => {
  const s = await start(t);
  const plan = await s.call("propose_import", pack);
  assert.match(plan.summary, /Show 27\.mkv -> S01E03 "Title 3"/);
  assert.equal(s.writes().length, 0, "a proposal must not change anything");

  const { result } = await s.apply(plan);
  assert.ok(result.outcome.every((entry: Json) => entry.ok));
  const { body } = s.writes()[0];
  assert.equal(body.name, "ManualImport");
  assert.equal(body.importMode, "auto");
  assert.deepEqual(body.files.map((f: Json) => [f.path, f.episodeIds, f.downloadId]), [
    ["/dl/pack/Show 27.mkv", [103], "ABC"], ["/dl/pack/Show 28.mkv", [104], "ABC"],
  ]);
  assert.equal(body.files[0].languages[0].name, "French", "uses what Sonarr filled in");
});

test("reports files that Sonarr silently failed to import", async (t) => {
  const fake = fakeSonarr();
  fake.state.failImports = true;
  const s = await start(t, fake);
  const { result } = await s.apply(await s.call("propose_import", pack));
  assert.match(result.note, /2 episode\(s\) were NOT imported/);
});

test("warns when an import replaces a file", async (t) => {
  const s = await start(t);
  const plan = await s.call("propose_import", { ...pack, files: [{ ...pack.files[0], episodes: [{ season: 1, episode: 1 }] }] });
  assert.match(plan.summary, /REPLACES the current file \/tv\/Show\/S1\/one\.mkv/);
  assert.match(plan.summary, /Not imported: Show 28\.mkv/);
});

test("refuses impossible mappings", async (t) => {
  const s = await start(t);
  const same = [{ season: 1, episode: 3 }];
  await assert.rejects(s.call("propose_import", { ...pack, files: pack.files.map((f) => ({ ...f, episodes: same })) }), /given to two files/);
  await assert.rejects(s.call("propose_import", { ...pack, files: [{ ...pack.files[0], episodes: [{ season: 9, episode: 1 }] }] }), /no S09E01/);
  await assert.rejects(s.call("propose_import", { ...pack, files: [{ ...pack.files[0], path: "/etc/passwd" }] }), /Not among/);
  await assert.rejects(s.call("propose_import", { ...pack, folder: "/dl" }), /exactly one source/);
});

test("swaps two library files in place", async (t) => {
  const s = await start(t);
  const plan = await s.call("propose_import", {
    series_id: 1, library: true,
    files: [
      { path: "/tv/Show/S1/one.mkv", episodes: [{ season: 1, episode: 2 }] },
      { path: "/tv/Show/S1/two.mkv", episodes: [{ season: 1, episode: 1 }] },
    ],
  });
  assert.doesNotMatch(plan.summary, /!/, "a clean swap has no warnings");
  const { result } = await s.apply(plan);
  assert.deepEqual(result.outcome.map((o: Json) => [o.episode, o.ok, o.file]), [
    ["S01E02", true, "/tv/Show/S1/one.mkv"], ["S01E01", true, "/tv/Show/S1/two.mkv"],
  ]);
  assert.equal(s.writes()[0].body.files[0].downloadId, undefined);
});

test("warns when moving a library file leaves an episode empty", async (t) => {
  const s = await start(t);
  const plan = await s.call("propose_import", { series_id: 1, library: true, files: [{ path: "/tv/Show/S1/one.mkv", episodes: [{ season: 1, episode: 3 }] }] });
  assert.match(plan.summary, /Left without a file: S01E01/);
});

test("a folder import keeps the originals and doesn't send the series id", async (t) => {
  const s = await start(t);
  await s.apply(await s.call("propose_import", { ...pack, download_id: undefined, folder: "/dl/pack" }));
  const query = s.calls.find((c) => c.method === "GET" && c.path === "/api/v3/manualimport")!.query;
  assert.deepEqual(query, { folder: "/dl/pack", filterExistingFiles: "false" });
  assert.equal(s.writes()[0].body.importMode, "copy");
});

test("an import is refused when the library changed after the plan", async (t) => {
  const fake = fakeSonarr();
  const s = await start(t, fake);
  const plan = await s.call("propose_import", { ...pack, files: [{ ...pack.files[0], episodes: [{ season: 1, episode: 1 }] }] });
  fake.state.files.delete(11);
  await assert.rejects(s.apply(plan), /library has changed/);
  assert.equal(s.writes().length, 0);
});

test("replaces a bad file: blocklists only its release, deletes it, searches", async (t) => {
  const s = await start(t);
  const plan = await s.call("propose_redownload", { series_id: 1, season: 1, episodes: [1] });
  assert.match(plan.summary, /DELETE \/tv\/Show\/S1\/one\.mkv/);
  assert.match(plan.summary, /Blocklist release Show\.S01E01\.BAD/);
  assert.doesNotMatch(plan.summary, /GOOD/);
  await s.apply(plan);
  assert.deepEqual(s.writes().map((c) => `${c.method} ${c.path}`), [
    "POST /api/v3/history/failed/50", "DELETE /api/v3/episodefile/11", "POST /api/v3/command",
  ]);
});

test("deletes nothing when the file changed after the plan", async (t) => {
  const fake = fakeSonarr();
  const s = await start(t, fake);
  const plan = await s.call("propose_redownload", { series_id: 1, season: 1, episodes: [1] });
  fake.state.files.get(11).path = "/tv/Show/S1/better.mkv";
  await assert.rejects(s.apply(plan), /Nothing was deleted/);
  assert.equal(s.writes().length, 0);
});

test("queue groups a season pack and shows why it is stuck", async (t) => {
  const record = (id: number, n: number) => ({
    id, downloadId: "ABC", title: "Show.Pack", series: { title: "Show" }, seasonNumber: 1, episode: { episodeNumber: n },
    trackedDownloadStatus: "warning", statusMessages: [{ title: "Show 27.mkv", messages: ["Unknown episode"] }],
  });
  const s = await setup(t, sonarr, { "GET /api/v3/queue": () => ({ records: [record(1, 3), record(2, 4), { id: 3, title: "fine", trackedDownloadStatus: "ok" }] }) });
  const queue = await s.call("queue", { only_problems: true });
  assert.equal(queue.length, 1);
  assert.deepEqual(queue[0].problems, ["Show 27.mkv: Unknown episode"]);
  assert.equal(queue[0].for.length, 2);
});

test("release search hides links with indexer keys, and only found releases can be grabbed", async (t) => {
  const release = { guid: "g1", indexerId: 7, indexer: "Idx", title: "Show.S01", size: 1, downloadUrl: "http://x?apikey=INDEXERKEY", rejections: ["Not an upgrade"] };
  const s = await setup(t, sonarr, { "GET /api/v3/release": () => [release], "POST /api/v3/release": () => ({}) }, { mode: "client" });
  await assert.rejects(s.call("propose_grab_release", { release_id: "7:g1" }), /search_releases first/);
  const found = await s.call("search_releases", { series_id: 1, season: 1 });
  assert.doesNotMatch(JSON.stringify(found), /INDEXERKEY/);
  await s.apply(await s.call("propose_grab_release", { release_id: "7:g1" }));
  assert.deepEqual(s.writes()[0].body, { guid: "g1", indexerId: 7 });
});

test("says when renaming is switched off, instead of claiming the names are fine", async (t) => {
  let renameEpisodes = false;
  const s = await setup(t, sonarr, { "GET /api/v3/series/1": () => ({ path: "/tv/Show" }), "GET /api/v3/rename": () => [], "GET /api/v3/config/naming": () => ({ renameEpisodes }) });
  await assert.rejects(s.call("propose_rename", { series_id: 1, season: 1 }), /switched off/);
  renameEpisodes = true;
  await assert.rejects(s.call("propose_rename", { series_id: 1, season: 1 }), /already match/);
});

test("a rename warns about subtitles and reports the ones that Sonarr moved", async (t) => {
  let subtitle = "/tv/Show/S2/bad - 02.fr.srt";
  const s = await setup(t, sonarr, {
    "GET /api/v3/series/1": () => ({ path: "/tv/Show" }),
    "GET /api/v3/rename": () => [{ existingPath: "S2/bad - 02.mkv", newPath: "S2/Show - S02E02.mkv", episodeFileId: 5 }],
    "GET /api/v3/filesystem": ({ query }) => query.path === "/tv/Show/"
      ? { directories: [{ path: "/tv/Show/S2/" }], files: [] }
      : { files: [{ path: subtitle }, { path: "/tv/Show/S2/bad - 02.mkv" }] },
    "POST /api/v3/command": () => { subtitle = "/tv/Show/S1/Show - S01E02.fr.srt"; return { id: 1, status: "completed" }; },
  }, { mode: "client" });
  const plan = await s.call("propose_rename", { series_id: 1, season: 2 });
  assert.match(plan.summary, /! This series has 1 separate subtitle file/);
  const { result } = await s.apply(plan);
  assert.deepEqual(result.subtitles.gone, ["/tv/Show/S2/bad - 02.fr.srt"]);
  assert.deepEqual(result.subtitles.new, ["/tv/Show/S1/Show - S01E02.fr.srt"]);
});
