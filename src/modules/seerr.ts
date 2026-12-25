import { z } from "zod";
import type { Json } from "../core/http.ts";
import type { Module } from "../core/module.ts";

const ISSUE_TYPES: Record<number, string> = { 1: "video", 2: "audio", 3: "subtitles", 4: "other" };
const ISSUE_STATUS: Record<number, string> = { 1: "open", 2: "resolved" };
const MEDIA_STATUS: Record<number, string> = { 1: "unknown", 2: "pending", 3: "processing", 4: "partially available", 5: "available", 6: "blocklisted", 7: "deleted" };
const REQUEST_STATUS: Record<number, string> = { 1: "pending", 2: "approved", 3: "declined", 4: "failed", 5: "completed" };
const paging = { limit: z.number().int().min(1).max(100).default(20), skip: z.number().int().min(0).default(0) };

export const seerr: Module = {
  name: "seerr",
  connection: { envPrefix: "SEERR", apiPath: "/api/v1", authHeaders: (apiKey) => ({ "X-Api-Key": apiKey }) },
  // /status needs no key, so it wouldn't notice a wrong one.
  ping: async (http) => {
    await http.get("/issue", { take: 1 });
    return `Seerr ${(await http.get("/status")).version}`;
  },
  instructions: `
Seerr (formerly Overseerr/Jellyseerr) is where people request media and report issues.
Start from an issue here, then investigate in the other Swiffarr servers. An issue gives you the Sonarr series id or Radarr movie id, and the Jellyfin item id, so you don't need to search by title.
Reporters are often vague or mistaken about the cause: verify in Sonarr, Radarr or Jellyfin before proposing a fix. Only propose resolving an issue once the fix has been verified, not when a download has merely started.`,

  register({ http, read, propose }) {
    // Seerr's media records have no title, so look it up.
    async function describeMedia(media: Json) {
      const path = media.mediaType === "tv" ? `/tv/${media.tmdbId}` : `/movie/${media.tmdbId}`;
      const details = await http.get(path).catch(() => null);
      return {
        title: details?.name ?? details?.title ?? "title lookup failed",
        type: media.mediaType,
        tmdb_id: media.tmdbId,
        tvdb_id: media.tvdbId ?? undefined,
        availability: MEDIA_STATUS[media.status],
        [media.mediaType === "tv" ? "sonarr_series_id" : "radarr_movie_id"]: media.externalServiceId ?? null,
        // Set only for a separate 4K Sonarr or Radarr.
        id_in_4k_server: media.externalServiceId4k ?? undefined,
        jellyfin_item_id: media.jellyfinMediaId ?? null,
      };
    }

    const describeIssue = async (issue: Json) => ({
      issue_id: issue.id,
      type: ISSUE_TYPES[issue.issueType],
      status: ISSUE_STATUS[issue.status],
      // Seerr stores 0 for "all"
      season: issue.problemSeason || "all or not given",
      episode: issue.problemEpisode || "all or not given",
      media: await describeMedia(issue.media),
      reported_by: issue.createdBy?.displayName,
      created: issue.createdAt,
      messages: (issue.comments ?? []).map((comment: Json) => ({ from: comment.user?.displayName, text: comment.message })),
    });

    read(
      "list_issues",
      "Issues reported by users, newest first, with the matching ids in Sonarr, Radarr and Jellyfin.",
      { status: z.enum(["open", "resolved", "all"]).default("open"), ...paging },
      async ({ status, limit, skip }) => {
        const page = await http.get("/issue", { filter: status, take: limit, skip, sort: "added" });
        return { total: page.pageInfo.results, issues: await Promise.all(page.results.map(describeIssue)) };
      },
    );

    read("get_issue", "One issue with its whole conversation.", { issue_id: z.number().int() }, async ({ issue_id }) =>
      describeIssue(await http.get(`/issue/${issue_id}`)));

    read(
      "list_requests",
      "Media requested by users, newest first.",
      { filter: z.enum(["all", "pending", "approved", "processing", "available", "unavailable", "failed"]).default("all"), ...paging },
      async ({ filter, limit, skip }) => {
        const page = await http.get("/request", { filter, take: limit, skip, sort: "added" });
        return {
          total: page.pageInfo.results,
          requests: await Promise.all(page.results.map(async (request: Json) => ({
            request_id: request.id,
            status: REQUEST_STATUS[request.status],
            media: await describeMedia({ ...request.media, mediaType: request.media.mediaType ?? request.type }),
            seasons: request.seasons?.map((s: Json) => s.seasonNumber),
            requested_by: request.requestedBy?.displayName,
            created: request.createdAt,
          }))),
        };
      },
    );

    propose(
      "update_issue",
      "Comment on an issue, change its status, or both.",
      { issue_id: z.number().int(), comment: z.string().min(1).optional(), status: z.enum(["open", "resolved"]).optional() },
      async ({ issue_id, comment, status }) => {
        if (!comment && !status) throw new Error("Give a comment, a status, or both.");
        const issue = await describeIssue(await http.get(`/issue/${issue_id}`));
        return {
          title: `Update issue ${issue_id}: ${issue.media.title}`,
          effects: [
            ...(comment ? [`Post this comment, visible to the reporter: ${comment}`] : []),
            ...(status ? [`Set status from ${issue.status} to ${status}`] : []),
          ],
          async run() {
            if (comment) await http.post(`/issue/${issue_id}/comment`, { message: comment });
            if (!status) return "Comment posted.";
            try {
              await http.post(`/issue/${issue_id}/${status}`);
            } catch (error) {
              throw new Error(`${comment ? "The comment was posted, but t" : "T"}he status was not changed: ${error instanceof Error ? error.message : error}`);
            }
            return `Issue is now ${status}.`;
          },
        };
      },
    );

    propose(
      "retry_request",
      "Send a failed request to Sonarr or Radarr again.",
      { request_id: z.number().int() },
      async ({ request_id }) => {
        const request = await http.get(`/request/${request_id}`);
        const media = await describeMedia({ ...request.media, mediaType: request.media.mediaType ?? request.type });
        return {
          title: `Retry request ${request_id}: ${media.title}`,
          effects: [`Send it to ${media.type === "tv" ? "Sonarr" : "Radarr"} again (currently ${REQUEST_STATUS[request.status]})`],
          async run() {
            await http.post(`/request/${request_id}/retry`);
            return "Request sent again.";
          },
        };
      },
    );
  },
};
