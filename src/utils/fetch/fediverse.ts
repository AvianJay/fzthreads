import fetch from "node-fetch";
import {normalizeThreadsUsername} from "../utils";
import {object} from "./profileData";

export type FediverseResolver = (username: string, waitMs?: number) => Promise<boolean | undefined>;

const LOOKUP_TIMEOUT_MS = 1200;
const LOOKUP_WAIT_MS = 700;
const STATUS_TTL_MS = 5 * 60 * 1000;
const ERROR_TTL_MS = 30 * 1000;

// Threads' web queries can omit the federation flag even with its Relay
// provider enabled. WebFinger publishes the account's actual ActivityPub identity.
export function createFediverseResolver({
  fetch: fetchUpstream,
  now = Date.now,
  timeoutMs = LOOKUP_TIMEOUT_MS,
  maxCacheEntries = 1000,
}: {
  fetch: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  maxCacheEntries?: number;
}): FediverseResolver {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 ||
      !Number.isSafeInteger(maxCacheEntries) || maxCacheEntries < 1) {
    throw new RangeError("Fediverse timeout and cache limit must be positive integers");
  }
  const cache = new Map<string, {status: boolean | undefined; expiresAt: number}>();
  const inflight = new Map<string, Promise<boolean | undefined>>();

  const lookup = async (username: string): Promise<boolean | undefined> => {
    const subject = `acct:${username}@threads.net`;
    const query = new URLSearchParams({resource: subject});
    try {
      const response = await fetchUpstream(`https://www.threads.net/.well-known/webfinger?${query}`, {
        headers: {Accept: "application/jrd+json, application/json"},
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
        size: 32 * 1024,
      });
      if (!response.ok) {
        await response.arrayBuffer();
        return response.status === 404 || response.status === 410 ? false : undefined;
      }
      const identity = object(await response.json());
      if (typeof identity?.subject !== "string" || identity.subject.toLowerCase() !== subject ||
          !Array.isArray(identity.links)) return undefined;
      const hasActor = identity.links.some(value => {
        const link = object(value);
        if (link?.rel !== "self" || link.type !== "application/activity+json" ||
            typeof link.href !== "string") return false;
        try {
          const url = new URL(link.href);
          return url.protocol === "https:" && !url.username && !url.password && !url.port &&
            /^(?:www\.)?threads\.(?:net|com)$/.test(url.hostname) &&
            /^\/ap\/users\/\d+\/?$/.test(url.pathname) && !url.search && !url.hash;
        } catch {
          return false;
        }
      });
      return hasActor ? true : undefined;
    } catch {
      // A timeout, rate limit or malformed identity is unknown, not disabled.
      return undefined;
    }
  };

  return async (rawUsername, waitMs = LOOKUP_WAIT_MS) => {
    const username = normalizeThreadsUsername(rawUsername).toLowerCase();
    if (!/^[a-z0-9._]{1,30}$/.test(username)) return undefined;
    const cached = cache.get(username);
    if (cached && cached.expiresAt > now()) return cached.status;

    let pending = inflight.get(username);
    if (!pending) {
      pending = lookup(username).then(status => {
        cache.delete(username);
        cache.set(username, {status, expiresAt: now() + (status === undefined ? ERROR_TTL_MS : STATUS_TTL_MS)});
        while (cache.size > maxCacheEntries) cache.delete(cache.keys().next().value!);
        return status;
      }).finally(() => { inflight.delete(username); });
      inflight.set(username, pending);
    }

    // Preserve the preview's remaining budget. A late lookup still warms the
    // shared cache; subsequent requests can enrich an already-cached post.
    const budget = Math.max(0, Math.min(waitMs, LOOKUP_WAIT_MS));
    if (budget === 0) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([pending, new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), budget);
      })]);
    } finally {
      clearTimeout(timer);
    }
  };
}

export const resolveFediverse = createFediverseResolver({fetch});

export async function enrichFediverseStatus<T extends {
  username: string;
  isFederated?: boolean;
  profile?: {isFederated?: boolean};
}>(content: T, resolve: FediverseResolver = resolveFediverse, waitMs?: number): Promise<T> {
  const status = content.profile ? content.profile.isFederated : content.isFederated;
  if (typeof status === "boolean") return content;
  try {
    const confirmed = await resolve(content.username, waitMs);
    if (typeof confirmed !== "boolean") return content;
    return content.profile
      ? {...content, profile: {...content.profile, isFederated: confirmed}}
      : {...content, isFederated: confirmed};
  } catch {
    return content;
  }
}
