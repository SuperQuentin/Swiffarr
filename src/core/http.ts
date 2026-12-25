// API payloads are large and version-dependent, so they stay untyped here and
// each module picks out the few fields it needs.
export type Json = any;
export type Query = Record<string, string | number | boolean | undefined>;

export interface Http {
  get(path: string, query?: Query, timeoutMs?: number): Promise<Json>;
  post(path: string, body?: unknown, query?: Query): Promise<Json>;
  del(path: string, query?: Query): Promise<Json>;
  /** Send form fields, for APIs that don't take JSON. */
  form(method: "POST" | "PATCH", path: string, fields: Query): Promise<Json>;
}

export interface Connection {
  /** Environment variable prefix, e.g. SONARR for SONARR_URL and SONARR_API_KEY. */
  envPrefix: string;
  /** Path added after the configured URL, e.g. /api/v3. */
  apiPath: string;
  authHeaders(apiKey: string): Record<string, string>;
}

export function createHttp(connection: Connection, env: NodeJS.ProcessEnv): Http {
  const { envPrefix, apiPath, authHeaders } = connection;

  async function request(method: string, path: string, query: Query = {}, body?: unknown, timeoutMs = 60_000) {
    // Read lazily: a missing key should be a readable tool error, not a server that fails to start.
    const baseUrl = env[`${envPrefix}_URL`]?.trim().replace(/\/+$/, "");
    const apiKey = env[`${envPrefix}_API_KEY`]?.trim();
    if (!baseUrl || !apiKey) {
      throw new Error(`Not configured: set ${envPrefix}_URL and ${envPrefix}_API_KEY in Swiffarr's .env file, then restart the MCP server.`);
    }

    // encodeURIComponent rather than URLSearchParams: Seerr rejects "+" for spaces.
    const search = Object.entries(query)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
      .join("&");
    const url = `${baseUrl}${apiPath}${path}${search ? `?${search}` : ""}`;

    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers: {
          Accept: "application/json",
          // fetch sets the type for a form by itself
          ...(body === undefined || body instanceof URLSearchParams ? {} : { "Content-Type": "application/json" }),
          ...authHeaders(apiKey),
        },
        body: body === undefined || body instanceof URLSearchParams ? body : JSON.stringify(body),
        // Never follow redirects: that could hand the API key to another host.
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const cause = error instanceof Error ? ((error.cause as Error | undefined)?.message || error.message) : String(error);
      const unsure = method === "GET" ? "" : " The change may or may not have gone through: check before retrying.";
      throw new Error(`${method} ${path} got no answer from ${baseUrl}: ${cause}.${unsure}`);
    }

    if (response.status >= 300 && response.status < 400) {
      throw new Error(`${baseUrl} redirected ${path} to ${response.headers.get("location")}. Set ${envPrefix}_URL to the final address (check http/https and the URL base).`);
    }
    const text = await response.text();
    if (!response.ok) {
      const hint = response.status === 401 || response.status === 403 ? ` Check ${envPrefix}_API_KEY.` : "";
      throw new Error(`${method} ${path} failed with HTTP ${response.status}.${hint} ${text.slice(0, 500)}`.trim());
    }
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`${method} ${path} did not return JSON. ${envPrefix}_URL may point at a login page or lack its URL base.`);
    }
  }

  return {
    get: (path, query, timeoutMs) => request("GET", path, query, undefined, timeoutMs),
    post: (path, body, query) => request("POST", path, query, body),
    del: (path, query) => request("DELETE", path, query),
    form: (method, path, fields) =>
      request(method, path, {}, new URLSearchParams(Object.entries(fields).filter(([, value]) => value !== undefined).map(([key, value]) => [key, String(value)]))),
  };
}
