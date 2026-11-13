import fetch from "node-fetch";
import {debugLog} from "../debugLog";
import {SHARE_RESOLVE_MS} from "./http";
import {login} from "./igLogin";

const THREADS_HOSTS = new Set([
  "threads.com", "www.threads.com", "threads.net", "www.threads.net",
]);
const SUCCESS_TTL_MS = 24 * 60 * 60 * 1000;
const FAILURE_TTL_MS = 60 * 1000;
const MAX_CACHE_ENTRIES = 5000;

function isThreadsUrl(url: URL): boolean {
  return url.protocol === "https:" && !url.username && !url.password &&
    !url.port && THREADS_HOSTS.has(url.hostname.toLowerCase());
}

function postCodeFromUrl(url: URL): string | undefined {
  if (!isThreadsUrl(url)) return;
  return url.pathname.match(/^\/(?:@[^/]+\/post|t)\/([A-Za-z0-9_-]+)\/?$/)?.[1];
}

async function configuredCookieHeader(): Promise<string | undefined> {
  // Use the normal credential loader, without initiating a password login.
  const credential = await login(true);
  if (!credential || !credential.token.startsWith("COOKIE:")) return;
  const cookies = JSON.parse(credential.token.slice(7));
  return Object.entries(cookies).map(([key, value]) => `${key}=${value}`).join("; ");
}

interface ShareResolverOptions {
  fetch?: typeof fetch;
  getCookieHeader?: typeof configuredCookieHeader;
  timeoutMs?: number;
  now?: () => number;
  warn?: (details: Record<string, string | number | boolean | undefined>) => void;
}

export function createThreadsShareResolver(options: ShareResolverOptions = {}) {
  const request = options.fetch || fetch;
  const getCookieHeader = options.getCookieHeader || configuredCookieHeader;
  const now = options.now || Date.now;
  const warn = options.warn || (details => console.warn("[ThreadsShare] Resolution failed", details));
  const cache = new Map<string, {postCode: string | undefined; expiresAt: number}>();
  const inflight = new Map<string, Promise<string | undefined>>();

  return async function resolveThreadsShareCode(
    shareCode: string,
    userAgent: string
  ): Promise<string | undefined> {
    if (!/^[A-Za-z0-9_-]+$/.test(shareCode)) return;
    const cached = cache.get(shareCode);
    if (cached && cached.expiresAt > now()) return cached.postCode;
    const pending = inflight.get(shareCode);
    if (pending) return pending;

    const resolution = (async () => {
      const signal = AbortSignal.timeout(options.timeoutMs || SHARE_RESOLVE_MS);
      const initialUrl = new URL(`https://www.threads.com/share/${shareCode}/`);
      let status: number | undefined;
      let hasCookie = false;
      let reason = "unresolved_redirect";

      async function resolve(cookieHeader?: string): Promise<string | undefined> {
        let url = initialUrl;
        reason = "unresolved_redirect";
        for (let hop = 0; hop < 10; hop++) {
          // Do not follow the canonical post: it can be login-gated/429 even
          // when the preceding Location already contains the required code.
          const response = await request(url.href, {
            method: "HEAD", redirect: "manual", signal,
            headers: {
              ...(userAgent ? {"User-Agent": userAgent} : {}),
              ...(cookieHeader ? {Cookie: cookieHeader} : {}),
            },
          });
          status = response.status;
          await response.arrayBuffer();
          const location = response.headers.get("location");
          if (status < 300 || status >= 400 || !location) {
            reason = status >= 400 ? "upstream_http_error" : "missing_redirect";
            return;
          }
          url = new URL(location, url);
          if (!isThreadsUrl(url)) {
            reason = "unsafe_redirect";
            return;
          }
          const postCode = postCodeFromUrl(url);
          if (postCode) return postCode;
        }
        reason = "redirect_limit";
        return;
      }

      try {
        let postCode = await resolve();
        if (!postCode && reason !== "unsafe_redirect" && !signal.aborted) {
          const cookieHeader = await getCookieHeader();
          hasCookie = Boolean(cookieHeader);
          if (cookieHeader && !signal.aborted) postCode = await resolve(cookieHeader);
        }
        if (postCode) {
          debugLog("share:resolved", {shareCode, postCode, status, hasCookie});
          return postCode;
        }
        if (signal.aborted) reason = "timeout";
      } catch {
        // Never log raw errors/headers/URLs: they may contain session data.
        reason = signal.aborted ? "timeout" : "request_error";
      }
      warn({shareCode, status, hasCookie, reason});
      return;
    })();

    inflight.set(shareCode, resolution);
    try {
      const postCode = await resolution;
      cache.delete(shareCode);
      cache.set(shareCode, {
        postCode, expiresAt: now() + (postCode ? SUCCESS_TTL_MS : FAILURE_TTL_MS),
      });
      while (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
      return postCode;
    } finally {
      inflight.delete(shareCode);
    }
  };
}

export default createThreadsShareResolver();
