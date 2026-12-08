import { requestUrl } from "obsidian";
import { NetworkError } from "./sync/api.ts";
import type { HttpFn } from "./sync/types.ts";

/**
 * HTTP through Obsidian's `requestUrl`, which works on desktop and mobile and
 * is not subject to browser cross-origin restrictions.
 */
export const obsidianHttp: HttpFn = async (request) => {
  const { "content-type": contentType, ...headers } = request.headers;
  try {
    const response = await requestUrl({
      url: request.url,
      method: request.method,
      headers,
      contentType,
      body: request.body,
      throw: false,
    });
    return { status: response.status, body: response.arrayBuffer };
  } catch (err) {
    throw new NetworkError(err instanceof Error ? err.message : String(err));
  }
};
