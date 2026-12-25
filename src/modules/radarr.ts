import { z } from "zod";
import {
  arrConnection, arrPing, createReleases, describeCandidate, describeFile, describeHistory, getCandidates,
  importModeFor, importModeSchema, isInside, matchesTitle, nothingToRename, redownloadChange, registerArrTools, runCommand,
} from "../core/arr.ts";
import type { Json } from "../core/http.ts";
import type { Module } from "../core/module.ts";

const movieId = z.number().int().describe("Radarr movie id, from find_movie");

export const radarr: Module = {
  name: "radarr",
  connection: arrConnection("RADARR"),
  ping: arrPing,
  instructions: `
Radarr manages movies, one file per movie.
To fix a download that won't import: queue(only_problems) -> import_candidates(download_id) -> find_movie -> check title, year and run time -> propose_import.
If a movie file has the wrong content or language: movie_details -> search_releases to see that something better exists -> propose_redownload.`,

  register(tools) {
    const { http, read, propose } = tools;
    registerArrTools(tools, "movie");
    const searchReleases = createReleases(tools);
    const getFiles = (id: number): Promise<Json[]> => http.get("/moviefile", { movieId: id });

    read(
      "find_movie",
      "Find movies in the Radarr library by title or TMDB id.",
      { title: z.string().optional(), tmdb_id: z.number().int().optional() },
      async ({ title, tmdb_id }) => {
        if (!title && !tmdb_id) throw new Error("Give a title or a tmdb_id.");
        const all: Json[] = await http.get("/movie", { tmdbId: tmdb_id });
        return all.filter((item) => !title || matchesTitle(item, title)).slice(0, 20).map((item) => ({
          movie_id: item.id,
          title: item.title,
          original_title: item.originalTitle,
          year: item.year,
          tmdb_id: item.tmdbId,
          monitored: item.monitored,
          status: item.status,
          has_file: item.hasFile,
          path: item.path,
        }));
      },
    );

    read(
      "movie_details",
      "A movie's file, with the languages and run time found in it, and its history, newest first.",
      { movie_id: movieId },
      async ({ movie_id }) => {
        const [movie, files, history] = await Promise.all([
          http.get(`/movie/${movie_id}`), getFiles(movie_id), http.get("/history/movie", { movieId: movie_id }),
        ]);
        return {
          title: movie.title,
          year: movie.year,
          original_language: movie.originalLanguage?.name,
          expected_minutes: movie.runtime,
          monitored: movie.monitored,
          files: files.map(describeFile),
          history: (history as Json[]).sort((a, b) => String(b.date).localeCompare(String(a.date))).slice(0, 30).map(describeHistory),
        };
      },
    );

    read(
      "parse_name",
      "How Radarr understands a release or file name. Useful to see why a match failed.",
      { name: z.string() },
      async ({ name }) => {
        const result = await http.get("/parse", { title: name });
        return {
          parsed_titles: result?.parsedMovieInfo?.movieTitles ?? null,
          year: result?.parsedMovieInfo?.year,
          matched_movie: result?.movie ? { movie_id: result.movie.id, title: result.movie.title, year: result.movie.year } : null,
        };
      },
    );

    read(
      "import_candidates",
      "List video files with Radarr's guess for each and why it refuses them. Give one source: a download from the queue, or a folder as Radarr sees it.",
      { download_id: z.string().optional(), folder: z.string().optional() },
      async ({ download_id, folder }) =>
        (await getCandidates(http, { download_id, folder }, "movieId")).map((candidate) => ({
          ...describeCandidate(candidate),
          guessed_movie: candidate.movie?.title ? `${candidate.movie.title} (${candidate.movie.year})` : null,
        })),
    );

    read(
      "search_releases",
      "Search the indexers for a movie without downloading. Can take a minute or more.",
      { movie_id: movieId, limit: z.number().int().min(1).max(100).default(25) },
      ({ movie_id, limit }) => searchReleases({ movieId: movie_id }, limit),
    );

    propose(
      "import",
      "Import a file as the movie you say it is, whatever its name.",
      {
        movie_id: movieId,
        download_id: z.string().optional().describe("Source: a download from the queue"),
        folder: z.string().optional().describe("Source: a folder as Radarr sees it"),
        path: z.string().describe("Exact path from import_candidates"),
        import_mode: importModeSchema,
      },
      async ({ movie_id, download_id, folder, path, import_mode }) => {
        const source = { download_id, folder };
        const mode = importModeFor(source, import_mode);
        const [movie, before, candidates] = await Promise.all([
          http.get(`/movie/${movie_id}`), getFiles(movie_id), getCandidates(http, source, "movieId"),
        ]);
        const candidate = candidates.find((c) => c.path === path);
        if (!candidate) throw new Error(`Not among the source's import candidates: ${path}`);
        const inLibrary = isInside(movie.path, path);
        const [judged = {}]: Json[] = await http.post("/manualimport", [{
          id: candidate.id,
          path,
          movieId: movie_id,
          quality: candidate.quality,
          languages: candidate.languages ?? [],
          releaseGroup: candidate.releaseGroup,
          downloadId: inLibrary ? undefined : download_id,
          indexerFlags: candidate.indexerFlags ?? 0,
        }]);
        return {
          title: `Import a file as ${movie.title} (${movie.year})`,
          effects: [
            `${candidate.relativePath || path} -> ${movie.title} (${movie.year})`,
            ...(inLibrary ? [] : [{
              auto: "The file is moved or copied as Radarr does for normal downloads",
              copy: "The file is copied or hardlinked, the original stays",
              move: "The file is MOVED out of its current folder",
            }[mode]]),
          ],
          warnings: [
            ...before.filter((file) => file.path !== path).map((file) => `REPLACES the current file ${file.path}`),
            ...(judged.rejections ?? []).map((rejection: Json) => `Radarr objects: ${rejection.reason}`),
          ],
          async run() {
            const ids = (list: Json[]) => list.map((file) => file.id).join();
            if (ids(await getFiles(movie_id)) !== ids(before)) throw new Error("Nothing was imported: the movie's file has changed since this plan.");
            const command = await runCommand(http, {
              name: "ManualImport",
              importMode: mode,
              files: [{
                path,
                folderName: candidate.folderName,
                movieId: movie_id,
                quality: judged.quality ?? candidate.quality,
                languages: judged.languages ?? candidate.languages,
                releaseGroup: judged.releaseGroup ?? candidate.releaseGroup,
                indexerFlags: judged.indexerFlags ?? candidate.indexerFlags ?? 0,
                downloadId: inLibrary ? undefined : download_id,
              }],
            });
            // "completed" doesn't mean that the file was accepted, so look at the outcome.
            const added = (await getFiles(movie_id)).find((file) => !before.some((old) => old.id === file.id));
            const note = added
              ? "The movie is linked to its new file."
              : command.status === "completed"
                ? "The file was NOT imported. Radarr's log has the reason."
                : "Radarr is still working. Check movie_details in a while.";
            return { note, command, file: added?.path ?? null };
          },
        };
      },
    );

    propose(
      "rename",
      "Rename a movie's file on disk to Radarr's naming format.",
      { movie_id: movieId },
      async ({ movie_id }) => {
        const renames: Json[] = await http.get("/rename", { movieId: movie_id });
        if (!renames.length) throw await nothingToRename(http, "renameMovies");
        return {
          title: `Rename ${renames.length} file(s)`,
          effects: renames.map((rename) => `${rename.existingPath} -> ${rename.newPath}`),
          run: () => runCommand(http, { name: "RenameFiles", movieId: movie_id, files: renames.map((rename) => rename.movieFileId) }),
        };
      },
    );

    propose(
      "redownload",
      "Replace a bad file (wrong language, corrupt, wrong movie): blocklist its release, delete it and search again. Look at search_releases first, to know that something better exists.",
      { movie_id: movieId },
      async ({ movie_id }) => {
        const [movie, files, history] = await Promise.all([
          http.get(`/movie/${movie_id}`), getFiles(movie_id), http.get("/history/movie", { movieId: movie_id }),
        ]);
        if (!files.length) throw new Error("This movie has no file to replace. Use propose_search.");
        return redownloadChange({
          http,
          title: `Replace ${movie.title} (${movie.year})`,
          fileResource: "moviefile",
          files,
          history,
          search: { name: "MoviesSearch", movieIds: [movie_id] },
          warnings: [],
        });
      },
    );

    propose("search", "Have Radarr search for a movie and download the best match.", { movie_id: movieId }, async ({ movie_id }) => {
      const movie = await http.get(`/movie/${movie_id}`);
      return {
        title: `Search and download ${movie.title} (${movie.year})`,
        effects: ["Download the best release found, if any"],
        run: () => runCommand(http, { name: "MoviesSearch", movieIds: [movie_id] }),
      };
    });

    propose("refresh", "Reload a movie's information and rescan its folder.", { movie_id: movieId }, async ({ movie_id }) => {
      const movie = await http.get(`/movie/${movie_id}`);
      return {
        title: `Refresh ${movie.title} (${movie.year})`,
        effects: [`Update its information and rescan ${movie.path}`],
        run: () => runCommand(http, { name: "RefreshMovie", movieIds: [movie_id] }),
      };
    });
  },
};
