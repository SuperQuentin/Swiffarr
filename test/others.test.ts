import assert from "node:assert/strict";
import { test } from "node:test";
import type { Json } from "../src/core/http.ts";
import { jellyfin } from "../src/modules/jellyfin.ts";
import { radarr } from "../src/modules/radarr.ts";
import { seerr } from "../src/modules/seerr.ts";
import { KEY, setup } from "./helpers.ts";

test("radarr imports a badly named file and checks the outcome", async (t) => {
  const files: Json[] = [{ id: 5, path: "/movies/Film/old.mkv" }];
  const s = await setup(t, radarr, {
    "GET /api/v3/movie/1": () => ({ id: 1, title: "Film", year: 2020, path: "/movies/Film" }),
    "GET /api/v3/moviefile": () => files,
    "GET /api/v3/manualimport": () => [{ id: 1, path: "/dl/xyz.mkv", quality: {}, languages: [] }],
    "POST /api/v3/manualimport": ({ body }) => body,
    "POST /api/v3/command": () => { files.splice(0, 1, { id: 6, path: "/movies/Film/Film.mkv" }); return { id: 1, status: "completed" }; },
  }, { mode: "client" });
  const plan = await s.call("propose_import", { movie_id: 1, download_id: "D", path: "/dl/xyz.mkv" });
  assert.match(plan.summary, /REPLACES the current file \/movies\/Film\/old\.mkv/);
  const { result } = await s.apply(plan);
  assert.equal(result.file, "/movies/Film/Film.mkv");
  assert.equal(s.writes()[0].body.files[0].movieId, 1);
});

test("radarr replaces a bad movie file", async (t) => {
  const file = { id: 5, path: "/movies/Film/old.mkv" };
  const s = await setup(t, radarr, {
    "GET /api/v3/movie/1": () => ({ id: 1, title: "Film", year: 2020, path: "/movies/Film" }),
    "GET /api/v3/moviefile": () => [file],
    "GET /api/v3/moviefile/5": () => file,
    "GET /api/v3/history/movie": () => [
      { id: 8, eventType: "grabbed", downloadId: "D", sourceTitle: "Film.BAD" },
      { id: 9, eventType: "downloadFolderImported", downloadId: "D", data: { importedPath: file.path } },
    ],
    "POST /api/v3/history/failed/8": () => undefined,
    "DELETE /api/v3/moviefile/5": () => undefined,
    "POST /api/v3/command": () => ({ id: 1, status: "completed" }),
  }, { mode: "client" });
  await s.apply(await s.call("propose_redownload", { movie_id: 1 }));
  assert.deepEqual(s.writes().map((c) => c.path), ["/api/v3/history/failed/8", "/api/v3/moviefile/5", "/api/v3/command"]);
});

test("seerr links an issue to Sonarr and Jellyfin, then comments and resolves", async (t) => {
  const issue = {
    id: 3, issueType: 2, status: 1, problemSeason: 2, problemEpisode: 0, createdBy: { displayName: "Ana", email: "ana@example.com" },
    media: { mediaType: "tv", tmdbId: 9, status: 5, externalServiceId: 42, jellyfinMediaId: "abc" },
    comments: [{ message: "wrong language", user: { displayName: "Ana" } }],
  };
  const s = await setup(t, seerr, {
    "GET /api/v1/issue": () => ({ pageInfo: { results: 1 }, results: [issue] }),
    "GET /api/v1/issue/3": () => issue,
    "GET /api/v1/tv/9": () => ({ name: "Show" }),
    "POST /api/v1/issue/3/comment": () => issue,
    "POST /api/v1/issue/3/resolved": () => issue,
  }, { mode: "client" });
  const { issues } = await s.call("list_issues");
  assert.equal(issues[0].type, "audio");
  assert.equal(issues[0].season, 2);
  assert.equal(issues[0].episode, "all or not given");
  assert.equal(issues[0].media.title, "Show");
  assert.equal(issues[0].media.sonarr_series_id, 42);
  assert.doesNotMatch(JSON.stringify(issues), /example\.com/);
  await s.apply(await s.call("propose_update_issue", { issue_id: 3, comment: "Fixed", status: "resolved" }));
  assert.deepEqual(s.writes().map((c) => c.path), ["/api/v1/issue/3/comment", "/api/v1/issue/3/resolved"]);
});

test("jellyfin shows tracks and refreshes an item", async (t) => {
  const id = "0123456789abcdef0123456789abcdef";
  const s = await setup(t, jellyfin, {
    "GET /Items": () => ({ Items: [{ Id: id, Type: "Episode", Name: "One", SeriesName: "Show", MediaStreams: [{ Type: "Audio", Language: "fre", DisplayTitle: "French AAC" }] }] }),
    [`POST /Items/${id}/Refresh`]: () => undefined,
  }, { mode: "client" });
  assert.deepEqual((await s.call("get_item", { item_id: id })).audio, ["fre: French AAC"]);
  assert.equal(s.calls[0].headers.authorization, `MediaBrowser Token="${KEY}"`);
  await s.apply(await s.call("propose_refresh_item", { item_id: id }));
  assert.equal(s.writes()[0].query.metadataRefreshMode, "Default");
  await assert.rejects(s.call("get_item", { item_id: "../System/Shutdown" }), /nvalid/);
});
