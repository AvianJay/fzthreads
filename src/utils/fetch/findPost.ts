import fetch from "node-fetch";
import {execFile} from "node:child_process";
import {createHash, randomUUID} from "node:crypto";
import https from "node:https";
import {promisify} from "node:util";
import { login, refreshToken } from "./igLogin";
import {debugLog} from "../debugLog";
import {enrichFediverseStatus, resolveFediverse} from "./fediverse";
import {readPoll} from "../poll";
import {readCustomLike, readInlineEmoji} from "../threadsEmojis";
import {
  Deadline,
  GRAPHQL_POST_MS,
  IG_BOOTSTRAP_MS,
  LEGACY_QUERY_MS,
  PAGE_CONTEXT_FETCH_MS,
  TOTAL_BUDGET_MS,
  signalFor,
} from "./http";
import {
  encodeThreadsPostCode,
  formatThreadsAuthorName,
  formatNumber,
  normalizeThreadsUsername,
  normalizeThreadsPostCode,
} from "../utils";

const THREADS_ICON_URL = "/favicon.png";
const THREADS_APP_ID = "238260118697367";
const THREADS_POST_PAGE_DOC_ID = "40207016378911804";
const THREADS_LEGACY_POST_DOC_ID = "7448594591874178";
const THREADS_DEFAULT_LSD = "hgmSkqDnLNFckqa7t1vJdn";
const THREADS_BROWSER_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36";
// Reduced from 3 to 1 for faster response (Discord crawler timeout is ~10s)
const THREADS_POST_PAGE_MAX_ATTEMPTS = 1;
const POST_CACHE_SUCCESS_TTL_MS = Number(process.env.POST_CACHE_SUCCESS_TTL_MS) || 5 * 60 * 1000;
// Failures must expire quickly: a deadline-induced false would otherwise
// poison the link for the whole success TTL.
const POST_CACHE_FAILURE_TTL_MS = Number(process.env.POST_CACHE_FAILURE_TTL_MS) || 30 * 1000;
const MAX_POST_CACHE_ENTRIES = 1000;
const PAGE_CONTEXT_FRESH_MS = Number(process.env.PAGE_CONTEXT_FRESH_MS) || 10 * 60 * 1000;
const PAGE_CONTEXT_STALE_MAX_MS = 60 * 60 * 1000;
// Background refresh of a stale context gets its own generous budget
// instead of the request deadline.
const PAGE_CONTEXT_BACKGROUND_FETCH_MS = 8_000;
const PAGE_CONTEXT_INVALIDATE_COOLDOWN_MS = 15_000;
const IG_BOOTSTRAP_CACHE_MS = 60 * 60 * 1000;
const LOGIN_COOKIE_CACHE_MS = 60 * 1000;
// Meta can reject logged-out queries from our IP for long stretches (401).
// While it does, go straight to the login cookie instead of spending ~1.5s
// of the response budget on anonymous retries and fallbacks.
const ANONYMOUS_QUERY_BLOCKED_MS = 15 * 60 * 1000;
// The legacy endpoint is rate limited per IP; stop hitting it for a while.
const LEGACY_RATE_LIMIT_COOLDOWN_MS = 15 * 60 * 1000;
const THREADS_WEB_SESSION_ID_LENGTH = 6;
const THREADS_SEC_CH_UA =
  '"Google Chrome";v="147", "Not.A/Brand";v="8", "Chromium";v="147"';
const THREADS_SEC_CH_UA_FULL_VERSION_LIST =
  '"Google Chrome";v="147.0.7727.137", "Not.A/Brand";v="8.0.0.0", "Chromium";v="147.0.7727.137"';
const THREADS_SEC_CH_UA_PLATFORM = '"macOS"';
const THREADS_SEC_CH_UA_PLATFORM_VERSION = '"15.5.0"';
const THREADS_SEC_CH_UA_MODEL = '""';
const THREADS_HTTPS_AGENT = new https.Agent({
  family: 4,
  keepAlive: true,
});
const THREADS_GENERATED_IG_DID = randomUUID().toUpperCase();
const execFileAsync = promisify(execFile);
const findPostCache = new Map<
  string,
  {
    expiresAt: number;
    value: Omit<ContentProps, "userAgent"> | false;
  }
>();
const findPostInflight = new Map<
  string,
  Promise<Omit<ContentProps, "userAgent"> | false>
>();
// Session-scoped page context (LSD token, spin params, ...) cached per
// host+credential. Only `referer` is post-specific and is rebuilt per request.
const pageContextCache = new Map<
  string,
  {context: Omit<ThreadsPageContext, "referer">; fetchedAt: number}
>();
const pageContextInflight = new Map<
  string,
  Promise<Omit<ThreadsPageContext, "referer"> | undefined>
>();
const pageContextInvalidatedAt = new Map<string, number>();
let igBootstrapCache:
  | {header: string | undefined; fetchedAt: number}
  | undefined;
let igBootstrapInflight: Promise<string | undefined> | undefined;
let loginCookieCache:
  | {header: string | undefined; fetchedAt: number}
  | undefined;
let anonymousQueryBlockedUntil = 0;
let legacyRateLimitedUntil = 0;

function evictOldestEntries(map: Map<string, unknown>, maxEntries: number) {
  while (map.size > maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

function getPageContextCacheKey(
  targetHost: string,
  externalCookieHeader?: string
): string {
  return `${targetHost}|${
    externalCookieHeader ? `auth:${shortHash(externalCookieHeader)}` : "anon"
  }`;
}

type ThreadsPageContext = {
  actorId?: string;
  cookieHeader?: string;
  csrfToken?: string;
  csr?: string;
  dtsg?: string;
  dyn?: string;
  hblp?: string;
  hs?: string;
  hsdp?: string;
  lsd: string;
  referer: string;
  sjsp?: string;
  siteData: {
    clientRevision?: string;
    cometEnv?: string;
    hasteSession?: string;
    hsi?: string;
    spinB?: string;
    spinR?: string;
    spinT?: string;
  };
  webBloksVersionId?: string;
};

type ThreadsPostPageQueryResult = {
  host: string;
  responseJson?: any;
  responseMessage?: string;
  status: number;
};

const writeRuntimeDebug = debugLog;

function getCount(...values: any[]): number {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }

    if (typeof value === "string") {
      const parsedValue = Number(value.replace(/,/g, ""));
      if (Number.isFinite(parsedValue)) return parsedValue;
    }
  }

  return 0;
}

function getStringMatch(text: string, pattern: RegExp): string | undefined {
  return text.match(pattern)?.[1];
}

export function normalizeThreadsPostResponse(response: any): any {
  const media = response?.data?.media;
  if (!media || typeof media.code !== "string" || !media.user) return response;
  // TargetQuery includes new metadata (custom_like) absent from DirectQuery.
  // Keep the existing parser and legacy-response fallback on a common shape.
  return {...response, data: {...response.data, data: {
    edges: [{node: {thread_items: [{post: media}]}}],
  }}};
}

function parseThreadsGraphQL(text: string): any {
  return normalizeThreadsPostResponse(JSON.parse(text.replace(/^\s*for\s*\(;;\);\s*/, "")));
}

function getJazoest(token: string): string {
  return `2${Array.from(token).reduce(
    (sum, character) => sum + character.charCodeAt(0),
    0
  )}`;
}

function getRandomSessionID(): string {
  const part = () => Math.random().toString(36).slice(2, 8);
  return `${part()}:${part()}:${part()}`;
}

function getRandomRequestID(): string {
  return Math.random().toString(36).slice(2, 2 + THREADS_WEB_SESSION_ID_LENGTH);
}

function encodeFormBody(details: Record<string, string>): string {
  return new URLSearchParams(details).toString();
}

function parseCookieSegments(cookieHeader: string): Map<string, string> {
  const cookies = new Map<string, string>();

  for (const segment of cookieHeader.split(/;\s*/)) {
    const trimmedSegment = segment.trim();
    if (!trimmedSegment) continue;
    const separatorIndex = trimmedSegment.indexOf("=");
    if (separatorIndex <= 0) continue;

    const key = trimmedSegment.slice(0, separatorIndex).trim();
    const value = trimmedSegment.slice(separatorIndex + 1).trim();
    if (!key || !value) continue;
    if (/^(domain|expires|max-age|path|secure|httponly|samesite)$/i.test(key)) {
      continue;
    }

    cookies.set(key, value);
  }

  return cookies;
}

function mergeCookieHeaders(...headers: Array<string | undefined>): string | undefined {
  const cookies = new Map<string, string>();

  for (const header of headers) {
    if (!header) continue;
    for (const [key, value] of parseCookieSegments(header)) {
      cookies.set(key, value);
    }
  }

  if (cookies.size === 0) return;

  return Array.from(cookies.entries())
    .map(([key, value]) => `${key}=${value}`)
    .join("; ");
}

function getCookieHeaderFromSetCookieHeaders(setCookieHeaders: string[]): string | undefined {
  return mergeCookieHeaders(
    ...setCookieHeaders.map(setCookieHeader => setCookieHeader.split(";")[0]?.trim())
  );
}

async function getInstagramBootstrapCookieHeader(
  deadline?: Deadline
): Promise<string | undefined> {
  // The mid/ig_did bootstrap cookies are stable — fetch them once an hour
  // instead of on every request.
  if (
    igBootstrapCache &&
    Date.now() - igBootstrapCache.fetchedAt < IG_BOOTSTRAP_CACHE_MS
  ) {
    return igBootstrapCache.header;
  }

  if (!igBootstrapInflight) {
    igBootstrapInflight = (async () => {
      try {
        const response = await fetch("https://www.instagram.com/", {
          agent: THREADS_HTTPS_AGENT,
          signal: signalFor(deadline, IG_BOOTSTRAP_MS),
          headers: {
            Accept:
              "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "zh-TW,zh;q=0.9,en-US;q=0.8,en;q=0.7",
            "User-Agent": THREADS_BROWSER_USER_AGENT,
          },
        });

        const setCookieHeaders = response.headers.raw()["set-cookie"] || [];
        const cookieHeader = getCookieHeaderFromSetCookieHeaders(setCookieHeaders);
        const cookies = cookieHeader ? parseCookieSegments(cookieHeader) : new Map();
        const mid = cookies.get("mid");
        const igDid = cookies.get("ig_did") || THREADS_GENERATED_IG_DID;

        const header = mergeCookieHeaders(
          mid ? `mid=${mid}` : undefined,
          `ig_did=${igDid}`,
          "ig_nrcb=1"
        );
        igBootstrapCache = {header, fetchedAt: Date.now()};
        return header;
      } catch (e) {
        writeRuntimeDebug("findPost:instagramBootstrap:error", {
          message: e instanceof Error ? e.message : String(e),
        });
        // Don't cache the fallback header — retry the real fetch next time.
        return mergeCookieHeaders(
          `ig_did=${THREADS_GENERATED_IG_DID}`,
          "ig_nrcb=1"
        );
      } finally {
        igBootstrapInflight = undefined;
      }
    })();
  }

  return igBootstrapInflight;
}

// 輔助函數：使用登入 Cookie直接發送請求（在無法取得 LSD 時）
async function executePostQueryWithCookie(
  postID: string,
  threadID: string,
  targetHost: string,
  cookieHeader: string,
  authorization?: string,
  deadline?: Deadline
): Promise<ThreadsPostPageQueryResult | undefined> {
  const origin = `https://${targetHost}`;
  const referer = `${origin}/t/${threadID}`;
  const requestID = getRandomRequestID();
  const webSessionID = getRandomSessionID();
  const bootstrapCookieHeader = await getInstagramBootstrapCookieHeader(deadline);
  const effectiveCookieHeader = mergeCookieHeaders(
    bootstrapCookieHeader,
    cookieHeader
  );
  const cookies = effectiveCookieHeader
    ? parseCookieSegments(effectiveCookieHeader)
    : new Map<string, string>();
  const csrfToken = cookies.get("csrftoken");
  const loggedInUserId = cookies.get("ds_user_id") || "0";

  // 從 cookie 提取 csrf token

  // 使用預設 LSD 或從 cookie 提取
  const lsd = THREADS_DEFAULT_LSD;

  const details = {
    av: loggedInUserId,
    __user: loggedInUserId,
    __a: "1",
    __req: requestID,
    __hs: "",
    dpr: "2",
    __ccg: "UNKNOWN",
    __rev: "",
    __s: webSessionID,
    __hsi: "",
    __comet_req: "122",
    lsd,
    jazoest: getJazoest(lsd),
    __spin_r: "",
    __spin_b: "trunk",
    __spin_t: "",
    __crn: "comet.barcelonawebloggedout.BarcelonaLoggedOutFeedColumnRoute",
    fb_api_caller_class: "RelayModern",
    fb_api_req_friendly_name: "BarcelonaPostPageTargetQuery",
    server_timestamps: "true",
    variables: getPostPageVariables(
      postID,
      loggedInUserId !== "0" || Boolean(authorization)
    ),
    doc_id: THREADS_POST_PAGE_DOC_ID,
  };

  try {
    const response = await fetch(`${origin}/api/graphql`, {
      agent: THREADS_HTTPS_AGENT,
      method: "POST",
      signal: signalFor(deadline, GRAPHQL_POST_MS),
      headers: {
        Accept: "*/*",
        "Accept-Language": "zh-TW,zh;q=0.9,en-US;q=0.8,en;q=0.7",
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: origin,
        Referer: referer,
        "Sec-Fetch-Dest": "empty",
        "Sec-Fetch-Mode": "cors",
        "Sec-Fetch-Site": "same-origin",
        "Sec-CH-Prefers-Color-Scheme": "dark",
        "Sec-CH-UA": THREADS_SEC_CH_UA,
        "Sec-CH-UA-Full-Version-List": THREADS_SEC_CH_UA_FULL_VERSION_LIST,
        "Sec-CH-UA-Mobile": "?0",
        "Sec-CH-UA-Model": THREADS_SEC_CH_UA_MODEL,
        "Sec-CH-UA-Platform": THREADS_SEC_CH_UA_PLATFORM,
        "Sec-CH-UA-Platform-Version": THREADS_SEC_CH_UA_PLATFORM_VERSION,
        "User-Agent": THREADS_BROWSER_USER_AGENT,
        Priority: "u=1, i",
        "X-Asbd-Id": "359341",
        ...(csrfToken ? {"X-Csrftoken": csrfToken} : {}),
        "X-Fb-Friendly-Name": "BarcelonaPostPageTargetQuery",
        "X-Fb-Lsd": lsd,
        "X-Ig-App-Id": THREADS_APP_ID,
        ...(loggedInUserId === "0"
          ? {"X-Logged-Out-Threads-Migrated-Request": "true"}
          : {}),
        "X-Root-Field-Name": "media",
        "X-Web-Session-Id": webSessionID,
        ...(authorization ? {Authorization: authorization} : {}),
        ...(effectiveCookieHeader ? {Cookie: effectiveCookieHeader} : {}),
      },
      body: encodeFormBody(details),
    });

    const responseJson = parseThreadsGraphQL(await response.text());

    writeRuntimeDebug("findPost:postPageQuery:cookieOnlyResponse", {
      host: targetHost,
      postID,
      status: response.status,
      hasPostData: hasPostData(responseJson),
      hasBootstrapCookie: Boolean(bootstrapCookieHeader),
      hasLoggedInUserId: loggedInUserId !== "0",
    });

    return {
      host: targetHost,
      responseJson,
      status: response.status,
    };
  } catch (e) {
    writeRuntimeDebug("findPost:postPageQuery:cookieOnlyError", {
      host: targetHost,
      postID,
      errorName: e instanceof Error ? e.name : undefined,
      hasLoggedInUserId: loggedInUserId !== "0",
    });
    return undefined;
  }
}

async function executeThreadsPostPageQueryWithCurl({
  cookieHeader,
  loginCookieHeader,
  csrfToken,
  details,
  authorization,
  lsd,
  referer,
  targetHost,
  webBloksVersionId,
  deadline,
}: {
  cookieHeader?: string;
  loginCookieHeader?: string;
  csrfToken?: string;
  details: Record<string, string>;
  authorization?: string;
  lsd: string;
  referer: string;
  targetHost: string;
  webBloksVersionId?: string;
  deadline?: Deadline;
}): Promise<ThreadsPostPageQueryResult | undefined> {
  if (deadline && deadline.remaining() < 2000) {
    writeRuntimeDebug("findPost:postPageQuery:curlSkippedDeadline", {
      host: targetHost,
      remainingMs: deadline.remaining(),
    });
    return;
  }

  const curlMaxTimeSeconds = deadline
    ? Math.max(1, Math.min(6, Math.ceil(deadline.remaining() / 1000)))
    : 6;
  // 合併頁面 cookie 和登入 cookie
  const effectiveCookieHeader = mergeCookieHeaders(cookieHeader, loginCookieHeader);
  const origin = `https://${targetHost}`;
  const args = [
    "-sS",
    "--compressed",
    "--max-time",
    String(curlMaxTimeSeconds),
    "--request",
    "POST",
    `${origin}/api/graphql`,
    "--header",
    "Accept: */*",
    "--header",
    "Accept-Language: zh-TW,zh;q=0.9,en-US;q=0.8,en;q=0.7",
    "--header",
    "Content-Type: application/x-www-form-urlencoded",
    "--header",
    `Origin: ${origin}`,
    "--header",
    `Referer: ${referer}`,
    "--header",
    "Sec-Fetch-Dest: empty",
    "--header",
    "Sec-Fetch-Mode: cors",
    "--header",
    "Sec-Fetch-Site: same-origin",
    "--header",
    "Sec-CH-Prefers-Color-Scheme: dark",
    "--header",
    `Sec-CH-UA: ${THREADS_SEC_CH_UA}`,
    "--header",
    `Sec-CH-UA-Full-Version-List: ${THREADS_SEC_CH_UA_FULL_VERSION_LIST}`,
    "--header",
    "Sec-CH-UA-Mobile: ?0",
    "--header",
    `Sec-CH-UA-Model: ${THREADS_SEC_CH_UA_MODEL}`,
    "--header",
    `Sec-CH-UA-Platform: ${THREADS_SEC_CH_UA_PLATFORM}`,
    "--header",
    `Sec-CH-UA-Platform-Version: ${THREADS_SEC_CH_UA_PLATFORM_VERSION}`,
    "--header",
    `User-Agent: ${THREADS_BROWSER_USER_AGENT}`,
    "--header",
    "Priority: u=1, i",
    "--header",
    "X-Asbd-Id: 359341",
    "--header",
    "X-Fb-Friendly-Name: BarcelonaPostPageTargetQuery",
    "--header",
    `X-Fb-Lsd: ${lsd}`,
    "--header",
    `X-Ig-App-Id: ${THREADS_APP_ID}`,
    "--header",
    "X-Logged-Out-Threads-Migrated-Request: true",
    "--header",
    "X-Root-Field-Name: media",
    "--data-raw",
    encodeFormBody(details),
    "--write-out",
    "\n__CURL_STATUS__:%{http_code}",
  ];

  if (webBloksVersionId) {
    args.push("--header", `X-Bloks-Version-Id: ${webBloksVersionId}`);
  }
  if (csrfToken) {
    args.push("--header", `X-Csrftoken: ${csrfToken}`);
  }
  if (authorization) {
    args.push("--header", `Authorization: ${authorization}`);
  }
  // 合併頁面 cookie 和登入 cookie，優先使用登入 cookie
  const finalCookieHeader = effectiveCookieHeader || cookieHeader;
  if (finalCookieHeader) {
    args.push("--cookie", finalCookieHeader);
  }

  try {
    const {stdout} = await execFileAsync("curl", args, {
      maxBuffer: 8 * 1024 * 1024,
      timeout: 8_000,
    });
    const statusMarker = "\n__CURL_STATUS__:";
    const markerIndex = stdout.lastIndexOf(statusMarker);
    const responseText =
      markerIndex >= 0 ? stdout.slice(0, markerIndex) : stdout;
    const status =
      markerIndex >= 0
        ? Number(stdout.slice(markerIndex + statusMarker.length).trim()) || 0
        : 0;
    const responseJson = parseThreadsGraphQL(responseText);

    writeRuntimeDebug("findPost:postPageQuery:curlResponse", {
      host: targetHost,
      status,
      hasPostData: hasPostData(responseJson),
      hasErrors: Array.isArray(responseJson?.errors),
      responseStatus:
        typeof responseJson?.status === "string" ? responseJson.status : undefined,
      responseMessage:
        typeof responseJson?.message === "string"
          ? responseJson.message
          : undefined,
    });

    return {
      host: targetHost,
      responseJson,
      responseMessage:
        typeof responseJson?.message === "string"
          ? responseJson.message
          : undefined,
      status,
    };
  } catch (e) {
    writeRuntimeDebug("findPost:postPageQuery:curlError", {
      host: targetHost,
      message: e instanceof Error ? e.message : String(e),
    });
    return;
  }
}

export function getPostPageVariables(postID: string, isLoggedIn = false): string {
  return JSON.stringify({
    postID,
    __relay_internal__pv__BarcelonaHasCommunityPermalinkPivotsrelayprovider: false,
    __relay_internal__pv__BarcelonaHasPodcastV2Consumptionrelayprovider: true,
    __relay_internal__pv__BarcelonaHasPodcastV2Productionrelayprovider: true,
    __relay_internal__pv__BarcelonaHasInsightsPermalinkUFIrelayprovider: false,
    __relay_internal__pv__BarcelonaIsLoggedInrelayprovider: isLoggedIn,
    __relay_internal__pv__BarcelonaShouldShowFediverseM1Featuresrelayprovider: true,
    __relay_internal__pv__BarcelonaHasDearAlgoConsumptionrelayprovider: true,
    __relay_internal__pv__BarcelonaHasMetaAiContentAttachmentsrelayprovider: false,
    __relay_internal__pv__BarcelonaHasMWRConsumptionrelayprovider: false,
    __relay_internal__pv__BarcelonaShouldFetchPostAuthorFullNamerelayprovider: true,
    __relay_internal__pv__BarcelonaMessagesHasLiveChatMessagingrelayprovider: false,
    __relay_internal__pv__BarcelonaHasEventBadgerelayprovider: false,
    __relay_internal__pv__BarcelonaMessagingHasMetaAIBotrelayprovider: false,
    __relay_internal__pv__BarcelonaHasMembersOnlyReplyConsumptionrelayprovider: true,
    __relay_internal__pv__BarcelonaGenAIRepliesEnabledrelayprovider: false,
    __relay_internal__pv__BarcelonaIsSearchDiscoveryEnabledrelayprovider: false,
    __relay_internal__pv__BarcelonaHasCommunitiesrelayprovider: true,
    __relay_internal__pv__BarcelonaHasGameScoreSharerelayprovider: true,
    __relay_internal__pv__BarcelonaHasPublicViewCountCardrelayprovider: true,
    __relay_internal__pv__BarcelonaHasCommunityEmojiUpdateCardrelayprovider: true,
    __relay_internal__pv__BarcelonaHasCommunityEntityCardrelayprovider: true,
    __relay_internal__pv__BarcelonaHasCommunityIntroCardrelayprovider: false,
    __relay_internal__pv__BarcelonaHasCommunityChampionCardrelayprovider: true,
    __relay_internal__pv__BarcelonaHasCommunityFounderCardrelayprovider: true,
    __relay_internal__pv__BarcelonaHasScorecardCommunityrelayprovider: true,
    __relay_internal__pv__BarcelonaHasSportTeamAllegianceCardrelayprovider: true,
    __relay_internal__pv__BarcelonaHasStitchedAttachmentrelayprovider: false,
    __relay_internal__pv__BarcelonaHasNewspaperLinkStylerelayprovider: false,
    __relay_internal__pv__BarcelonaHasMessagingrelayprovider: true,
    __relay_internal__pv__BarcelonaHasProfileUpdatePostrelayprovider: true,
    __relay_internal__pv__BarcelonaHasLiveChatHostlessUIrelayprovider: true,
    __relay_internal__pv__BarcelonaOptionalCookiesEnabledrelayprovider: true,
    __relay_internal__pv__BarcelonaShouldFulfillLightboxQueryrelayprovider: true,
    __relay_internal__pv__BarcelonaHasUnseenRepliesrelayprovider: false,
    __relay_internal__pv__BarcelonaHasWebFaviconsrelayprovider: true,
    __relay_internal__pv__BarcelonaIsCrawlerrelayprovider: false,
    __relay_internal__pv__BarcelonaHasDearAlgoWebProductionrelayprovider: false,
    __relay_internal__pv__BarcelonaHasCommunityTopContributorsrelayprovider: false,
    __relay_internal__pv__BarcelonaHasTopLevelSaveButtonrelayprovider: false,
    __relay_internal__pv__BarcelonaHasCustomLikesConsumptionrelayprovider: true,
    __relay_internal__pv__BarcelonaHasViewerRepliedrelayprovider: true,
    __relay_internal__pv__BarcelonaHasPrivateRepliesDeprecationrelayprovider: true,
    __relay_internal__pv__BarcelonaHasGhostPostEmojiActivationrelayprovider: false,
    __relay_internal__pv__BarcelonaHasGhostPostProductionrelayprovider: false,
    __relay_internal__pv__BarcelonaHasKeyboardShortcutsrelayprovider: true,
    __relay_internal__pv__BarcelonaHasSaveCountrelayprovider: false,
    __relay_internal__pv__BarcelonaHasNewsletterLinkPreviewrelayprovider: false,
    __relay_internal__pv__BarcelonaIsLoggedOutShareTestEnabledrelayprovider: true,
    __relay_internal__pv__BarcelonaHasPodcastTranscriptConsumptionrelayprovider: true,
    __relay_internal__pv__BarcelonaHasPublicViewCountShareCardrelayprovider: true,
    __relay_internal__pv__BarcelonaShouldShowFediverseM075Featuresrelayprovider: true,
    __relay_internal__pv__BarcelonaIsInternalUserrelayprovider: false,
  });
}

function getLegacyPostVariables(postID: string): string {
  return JSON.stringify({
    check_for_unavailable_replies: true,
    first: 10,
    postID,
    __relay_internal__pv__BarcelonaIsLoggedInrelayprovider: true,
    __relay_internal__pv__BarcelonaIsThreadContextHeaderEnabledrelayprovider:
      false,
    __relay_internal__pv__BarcelonaIsThreadContextHeaderFollowButtonEnabledrelayprovider:
      false,
    __relay_internal__pv__BarcelonaUseCometVideoPlaybackEnginerelayprovider:
      false,
    __relay_internal__pv__BarcelonaOptionalCookiesEnabledrelayprovider: false,
    __relay_internal__pv__BarcelonaIsViewCountEnabledrelayprovider: false,
    __relay_internal__pv__BarcelonaShouldShowFediverseM075Featuresrelayprovider:
      false,
  });
}

function hasPostData(responseJson: any): boolean {
  return (
    Array.isArray(responseJson?.data?.data?.edges) &&
    responseJson.data.data.edges.length > 0
  );
}

async function fetchThreadsPageContext(
  threadID: string,
  targetHost: string,
  externalCookieHeader?: string,
  fetchTimeoutMs: number = PAGE_CONTEXT_FETCH_MS,
  deadline?: Deadline
): Promise<Omit<ThreadsPageContext, "referer"> | undefined> {
  // Redirects are followed manually with a cookie jar: Meta's 302s set
  // cookies that must be sent on the next hop, otherwise a cookie'd fetch
  // loops on "/" forever (node-fetch does not accumulate Set-Cookie across
  // redirects).
  const fetchPage = async (cookieHeader?: string) => {
    const jar = cookieHeader ? parseCookieSegments(cookieHeader) : new Map<string, string>();
    const jarHeader = () =>
      jar.size > 0
        ? Array.from(jar.entries())
            .map(([key, value]) => `${key}=${value}`)
            .join("; ")
        : undefined;

    let url = `https://${targetHost}/t/${threadID}`;
    for (let hop = 0; hop < 5; hop++) {
      const currentJarHeader = jarHeader();
      const response = await fetch(url, {
        agent: THREADS_HTTPS_AGENT,
        signal: signalFor(deadline, fetchTimeoutMs),
        redirect: "manual",
        headers: {
          Accept:
            "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "zh-TW,zh;q=0.9,en-US;q=0.8,en;q=0.7",
          "User-Agent": THREADS_BROWSER_USER_AGENT,
          ...(currentJarHeader ? {Cookie: currentJarHeader} : {}),
        },
      });

      const setCookieHeaders = response.headers.raw()["set-cookie"] || [];
      for (const setCookieHeader of setCookieHeaders) {
        for (const [key, value] of parseCookieSegments(
          setCookieHeader.split(";")[0] || ""
        )) {
          jar.set(key, value);
        }
      }

      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location) {
        url = new URL(location, url).href;
        continue;
      }

      return {
        response,
        html: await response.text(),
        accumulatedCookieHeader: jarHeader(),
      };
    }

    throw new Error(`maximum redirect reached at: ${url}`);
  };

  try {
    let postPageResponse;
    let postPageHtml;
    let pageCookieHeader: string | undefined;
    let usedExternalCookie = false;

    if (externalCookieHeader) {
      try {
        ({
          response: postPageResponse,
          html: postPageHtml,
          accumulatedCookieHeader: pageCookieHeader,
        } = await fetchPage(externalCookieHeader));
        usedExternalCookie = true;
      } catch (cookieFetchError) {
        // An expired session cookie sends the page into a login redirect
        // loop. The anonymous page's LSD token still works with login
        // cookies attached to the GraphQL POST, so fall back to it.
        writeRuntimeDebug("findPost:pageContext:cookieFetchFailed", {
          host: targetHost,
          threadID,
          message:
            cookieFetchError instanceof Error
              ? cookieFetchError.message
              : String(cookieFetchError),
        });
        ({
          response: postPageResponse,
          html: postPageHtml,
          accumulatedCookieHeader: pageCookieHeader,
        } = await fetchPage());
      }
    } else {
      ({
        response: postPageResponse,
        html: postPageHtml,
        accumulatedCookieHeader: pageCookieHeader,
      } = await fetchPage());
    }

    let lsd = getStringMatch(
      postPageHtml,
      /"LSD",\[\],\{"token":"([^"]+)"\}/
    );

    if (!lsd && externalCookieHeader && usedExternalCookie) {
      writeRuntimeDebug("findPost:pageContext:retryingWithoutExternalCookie", {
        host: targetHost,
        threadID,
        status: postPageResponse.status,
      });
      ({
        response: postPageResponse,
        html: postPageHtml,
        accumulatedCookieHeader: pageCookieHeader,
      } = await fetchPage());
      usedExternalCookie = false;
      lsd = getStringMatch(postPageHtml, /"LSD",\[\],\{"token":"([^"]+)"\}/);
    }

    if (!lsd) {
      writeRuntimeDebug("findPost:pageContext:missingLsd", {
        host: targetHost,
        threadID,
        status: postPageResponse.status,
        finalUrl: postPageResponse.url,
        usedExternalCookie,
      });
      return;
    }

    const cookieHeader = pageCookieHeader;

    const csrfToken = cookieHeader
      ? getStringMatch(cookieHeader, /csrftoken=([^;]+)/)
      : undefined;
    const hs =
      getStringMatch(postPageHtml, /"__hs":"([^"]+)"/) ||
      getStringMatch(postPageHtml, /"haste_session":"([^"]+)"/);

    return {
      actorId: usedExternalCookie
        ? getStringMatch(postPageHtml, /"NON_FACEBOOK_USER_ID"\s*:\s*"?([1-9]\d*)\b/)
        : undefined,
      cookieHeader: cookieHeader || undefined,
      csrfToken,
      csr: getStringMatch(postPageHtml, /"__csr":"([^"]+)"/),
      dtsg: usedExternalCookie
        ? getStringMatch(postPageHtml, /"DTSGInitialData",\s*\[\],\s*\{\s*"token":"([^"]+)"/)
        : undefined,
      dyn: getStringMatch(postPageHtml, /"__dyn":"([^"]+)"/),
      hblp: getStringMatch(postPageHtml, /"__hblp":"([^"]+)"/),
      hs,
      hsdp: getStringMatch(postPageHtml, /"__hsdp":"([^"]+)"/),
      lsd,
      sjsp: getStringMatch(postPageHtml, /"__sjsp":"([^"]+)"/),
      siteData: {
        clientRevision: getStringMatch(
          postPageHtml,
          /"client_revision":(\d+)/
        ),
        cometEnv: getStringMatch(postPageHtml, /"comet_env":(\d+)/),
        hasteSession: getStringMatch(
          postPageHtml,
          /"haste_session":"([^"]+)"/
        ),
        hsi: getStringMatch(postPageHtml, /"hsi":"([^"]+)"/),
        spinB: getStringMatch(postPageHtml, /"__spin_b":"([^"]+)"/),
        spinR: getStringMatch(postPageHtml, /"__spin_r":(\d+)/),
        spinT: getStringMatch(postPageHtml, /"__spin_t":(\d+)/),
      },
      webBloksVersionId: getStringMatch(
        postPageHtml,
        /"WebBloksVersioningID",\[\],\{"versioningID":"([^"]+)"/
      ),
    };
  } catch (e) {
    writeRuntimeDebug("findPost:pageContext:error", {
      host: targetHost,
      threadID,
      message: e instanceof Error ? e.message : String(e),
    });
    return;
  }
}

function startPageContextRefresh(
  cacheKey: string,
  threadID: string,
  targetHost: string,
  externalCookieHeader?: string
): Promise<Omit<ThreadsPageContext, "referer"> | undefined> {
  const inflight = pageContextInflight.get(cacheKey);
  if (inflight) return inflight;

  const refresh = fetchThreadsPageContext(
    threadID,
    targetHost,
    externalCookieHeader,
    PAGE_CONTEXT_BACKGROUND_FETCH_MS
  )
    .then(context => {
      if (context) {
        pageContextCache.set(cacheKey, {context, fetchedAt: Date.now()});
        evictOldestEntries(pageContextCache, 50);
      }
      return context;
    })
    .catch(() => undefined)
    .finally(() => {
      pageContextInflight.delete(cacheKey);
    });

  pageContextInflight.set(cacheKey, refresh);
  return refresh;
}

async function getThreadsPageContext(
  threadID: string,
  targetHost: string,
  externalCookieHeader?: string,
  deadline?: Deadline
): Promise<ThreadsPageContext | undefined> {
  const cacheKey = getPageContextCacheKey(targetHost, externalCookieHeader);
  // The context is session-scoped, so any post's referer works with it.
  const referer = `https://${targetHost}/t/${threadID}`;
  const cached = pageContextCache.get(cacheKey);
  const age = cached ? Date.now() - cached.fetchedAt : Infinity;

  if (cached && age < PAGE_CONTEXT_FRESH_MS) {
    return {...cached.context, referer};
  }

  if (cached && age < PAGE_CONTEXT_STALE_MAX_MS) {
    void startPageContextRefresh(
      cacheKey,
      threadID,
      targetHost,
      externalCookieHeader
    );
    writeRuntimeDebug("findPost:pageContext:staleHit", {
      host: targetHost,
      ageMs: age,
    });
    return {...cached.context, referer};
  }

  const context = await (pageContextInflight.get(cacheKey) ??
    fetchThreadsPageContext(
      threadID,
      targetHost,
      externalCookieHeader,
      PAGE_CONTEXT_FETCH_MS,
      deadline
    ).then(fetched => {
      if (fetched) {
        pageContextCache.set(cacheKey, {context: fetched, fetchedAt: Date.now()});
        evictOldestEntries(pageContextCache, 50);
      }
      return fetched;
    }));

  if (!context) {
    // The deadline-bounded fetch failed (Meta can take >4s on the
    // cookie-authenticated page). Warm the cache in the background with the
    // generous budget so the next request for any post succeeds fast.
    void startPageContextRefresh(
      cacheKey,
      threadID,
      targetHost,
      externalCookieHeader
    );
    return undefined;
  }

  return {...context, referer};
}

function invalidatePageContext(
  targetHost: string,
  externalCookieHeader?: string
) {
  const cacheKey = getPageContextCacheKey(targetHost, externalCookieHeader);
  const lastInvalidatedAt = pageContextInvalidatedAt.get(cacheKey) || 0;
  if (Date.now() - lastInvalidatedAt < PAGE_CONTEXT_INVALIDATE_COOLDOWN_MS) {
    return;
  }

  pageContextInvalidatedAt.set(cacheKey, Date.now());
  pageContextCache.delete(cacheKey);
  writeRuntimeDebug("findPost:pageContext:invalidated", {host: targetHost});
}

async function executeThreadsPostPageQuery(
  postID: string,
  threadID: string,
  targetHost: string,
  authorization?: string,
  externalCookieHeader?: string,
  deadline?: Deadline
): Promise<ThreadsPostPageQueryResult | undefined> {
  if (deadline?.expired()) return;

  const pageContext = await getThreadsPageContext(
    threadID,
    targetHost,
    externalCookieHeader,
    deadline
  );

  // 如果有登入 cookie 但頁面上下文獲取失敗，仍然嘗試用登入 cookie 發送請求
  if (!pageContext && externalCookieHeader) {
    writeRuntimeDebug("findPost:pageContext:usingExternalCookieOnly", {
      host: targetHost,
      threadID,
      hasExternalCookie: Boolean(externalCookieHeader),
    });

    // 使用登入 cookie 直接發送請求（即使沒有 LSD）
    return await executePostQueryWithCookie(
      postID,
      threadID,
      targetHost,
      externalCookieHeader,
      authorization,
      deadline
    );
  }

  if (!pageContext) return;

  const {
    cookieHeader: pageCookieHeader,
    csrfToken,
    csr,
    dyn,
    hblp,
    hs,
    hsdp,
    lsd,
    referer,
    siteData,
    sjsp,
    webBloksVersionId,
  } = pageContext;
  let instagramBootstrapCookieHeader: string | undefined;
  const initialCookieHeader = mergeCookieHeaders(
    externalCookieHeader,
    pageCookieHeader
  );
  const initialCookies = initialCookieHeader
    ? parseCookieSegments(initialCookieHeader)
    : new Map<string, string>();
  const loggedInUserId = initialCookies.get("ds_user_id") || "0";
  const effectiveCsrfToken = initialCookies.get("csrftoken") || csrfToken;
  const dtsg = externalCookieHeader ? pageContext.dtsg : undefined;
  let cookieHeader = initialCookieHeader;
  const requestID = getRandomRequestID();
  const webSessionID = getRandomSessionID();
  const details = {
    av: dtsg ? (pageContext.actorId || loggedInUserId) : loggedInUserId,
    // Threads keeps the Facebook user field at zero for a cookie session.
    __user: dtsg ? "0" : loggedInUserId,
    __a: "1",
    __req: requestID,
    __hs: hs || siteData.hasteSession || "",
    dpr: "2",
    __ccg: "UNKNOWN",
    __rev: siteData.clientRevision || "",
    __s: webSessionID,
    __hsi: siteData.hsi || "",
    __comet_req: siteData.cometEnv || "122",
    lsd,
    jazoest: getJazoest(dtsg || lsd),
    ...(dtsg ? {fb_dtsg: dtsg} : {}),
    __spin_r: siteData.spinR || "",
    __spin_b: siteData.spinB || "trunk",
    __spin_t: siteData.spinT || "",
    ...(dyn ? {__dyn: dyn} : {}),
    ...(csr ? {__csr: csr} : {}),
    ...(hsdp ? {__hsdp: hsdp} : {}),
    ...(hblp ? {__hblp: hblp} : {}),
    ...(sjsp ? {__sjsp: sjsp} : {}),
    __crn: "comet.barcelonawebloggedout.BarcelonaLoggedOutFeedColumnRoute",
    fb_api_caller_class: "RelayModern",
    fb_api_req_friendly_name: "BarcelonaPostPageTargetQuery",
    server_timestamps: "true",
    variables: getPostPageVariables(
      postID,
      Boolean(dtsg || authorization) || loggedInUserId !== "0"
    ),
    doc_id: THREADS_POST_PAGE_DOC_ID,
  };

  const sendPostPageQuery = async (cookieValue?: string) => {
    const origin = `https://${targetHost}`;
    const response = await fetch(`${origin}/api/graphql`, {
      agent: THREADS_HTTPS_AGENT,
      method: "POST",
      signal: signalFor(deadline, GRAPHQL_POST_MS),
      headers: {
        Accept: "*/*",
        "Accept-Language": "zh-TW,zh;q=0.9,en-US;q=0.8,en;q=0.7",
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: origin,
        Referer: referer,
        "Sec-Fetch-Dest": "empty",
        "Sec-Fetch-Mode": "cors",
        "Sec-Fetch-Site": "same-origin",
        "Sec-CH-Prefers-Color-Scheme": "dark",
        "Sec-CH-UA": THREADS_SEC_CH_UA,
        "Sec-CH-UA-Full-Version-List": THREADS_SEC_CH_UA_FULL_VERSION_LIST,
        "Sec-CH-UA-Mobile": "?0",
        "Sec-CH-UA-Model": THREADS_SEC_CH_UA_MODEL,
        "Sec-CH-UA-Platform": THREADS_SEC_CH_UA_PLATFORM,
        "Sec-CH-UA-Platform-Version": THREADS_SEC_CH_UA_PLATFORM_VERSION,
        "User-Agent": THREADS_BROWSER_USER_AGENT,
        Priority: "u=1, i",
        "X-Asbd-Id": "359341",
        ...(webBloksVersionId
          ? {"X-Bloks-Version-Id": webBloksVersionId}
          : {}),
        ...(effectiveCsrfToken ? {"X-Csrftoken": effectiveCsrfToken} : {}),
        "X-Fb-Friendly-Name": "BarcelonaPostPageTargetQuery",
        "X-Fb-Lsd": lsd,
        "X-Ig-App-Id": THREADS_APP_ID,
        ...(!dtsg && loggedInUserId === "0"
          ? {"X-Logged-Out-Threads-Migrated-Request": "true"}
          : {}),
        "X-Root-Field-Name":
          "media",
        "X-Web-Session-Id": webSessionID,
        ...(authorization ? {Authorization: authorization} : {}),
        ...(cookieValue ? {Cookie: cookieValue} : {}),
      },
      body: encodeFormBody(details),
    });

    return {
      response,
      responseText: await response.text(),
      responseCookieHeader: getCookieHeaderFromSetCookieHeaders(
        response.headers.raw()["set-cookie"] || []
      ),
      responseMid: response.headers.get("ig-set-x-mid") || undefined,
    };
  };

  let {
    response: fetchThreadsAPI,
    responseText,
    responseCookieHeader,
    responseMid,
  } = await sendPostPageQuery(cookieHeader);

  if (fetchThreadsAPI.status === 401 && !authorization) {
    // The cached session context may have been rotated by Meta.
    invalidatePageContext(targetHost, externalCookieHeader);
    instagramBootstrapCookieHeader =
      await getInstagramBootstrapCookieHeader(deadline);
    cookieHeader = mergeCookieHeaders(
      cookieHeader,
      responseCookieHeader,
      instagramBootstrapCookieHeader,
      responseMid ? `mid=${responseMid}` : undefined
    );

    if (cookieHeader && !deadline?.expired()) {
      writeRuntimeDebug("findPost:postPageQuery:retryingWithResponseCookies", {
        postID,
        hadResponseMid: Boolean(responseMid),
        hadResponseCookies: Boolean(responseCookieHeader),
      });

      ({
        response: fetchThreadsAPI,
        responseText,
        responseCookieHeader,
        responseMid,
      } = await sendPostPageQuery(cookieHeader));
    }
  }

  try {
    const responseJson = parseThreadsGraphQL(responseText);
    const responseMessage =
      typeof responseJson?.message === "string" ? responseJson.message : undefined;

    if (responseJson?.errors?.[0]?.summary === "Not Logged In") {
      invalidatePageContext(targetHost, externalCookieHeader);
    }

    if (!authorization && !externalCookieHeader && fetchThreadsAPI.status === 401 && responseMessage) {
      writeRuntimeDebug("findPost:postPageQuery:tryingCurlFallback", {
        host: targetHost,
        postID,
      });
      const curlResult = await executeThreadsPostPageQueryWithCurl({
        cookieHeader,
        loginCookieHeader: externalCookieHeader,
        csrfToken,
        details,
        authorization,
        lsd,
        referer,
        targetHost,
        webBloksVersionId,
        deadline,
      });

      if (curlResult?.responseJson && hasPostData(curlResult.responseJson)) {
        return curlResult;
      }
    }

    writeRuntimeDebug("findPost:postPageQuery:response", {
      host: targetHost,
      postID,
      status: fetchThreadsAPI.status,
      hasPostData: hasPostData(responseJson),
      hasErrors: Array.isArray(responseJson?.errors),
      errorSummary:
        typeof responseJson?.errors?.[0]?.summary === "string"
          ? responseJson.errors[0].summary
          : undefined,
      errorMessage:
        typeof responseJson?.errors?.[0]?.message === "string"
          ? responseJson.errors[0].message
          : undefined,
      responseStatus:
        typeof responseJson?.status === "string" ? responseJson.status : undefined,
      responseMessage,
      hasAuthorization: Boolean(authorization),
      hasCookieHeader: Boolean(cookieHeader),
      hasInstagramBootstrapCookieHeader: Boolean(instagramBootstrapCookieHeader),
      hasResponseCookieHeader: Boolean(responseCookieHeader),
      hasResponseMid: Boolean(responseMid),
      hasDyn: Boolean(dyn),
      hasCsr: Boolean(csr),
      hasHsdp: Boolean(hsdp),
      hasHblp: Boolean(hblp),
      hasSjsp: Boolean(sjsp),
    });
    return {
      host: targetHost,
      responseJson,
      responseMessage,
      status: fetchThreadsAPI.status,
    };
  } catch (e) {
    writeRuntimeDebug("findPost:postPageQuery:parseError", {
      host: targetHost,
      postID,
      status: fetchThreadsAPI.status,
      errorName: e instanceof Error ? e.name : undefined,
      hasAuthorization: Boolean(authorization),
      hasCookieHeader: Boolean(cookieHeader),
    });
    return {
      host: targetHost,
      status: fetchThreadsAPI.status,
    };
  }
}

async function fetchThreadsPostPageQuery(
  postID: string,
  threadID: string,
  authorization?: string,
  cookieHeader?: string,
  deadline?: Deadline
): Promise<any | undefined> {
  const primaryResult = await executeThreadsPostPageQuery(
    postID,
    threadID,
    "www.threads.com",
    authorization,
    cookieHeader,
    deadline
  );

  const shouldTryThreadsNet =
    !authorization &&
    !deadline?.expired() &&
    Boolean(
      primaryResult &&
        (primaryResult.status === 401 ||
          primaryResult.responseMessage?.includes("請幾分鐘後再試一次") ||
          primaryResult.responseMessage
            ?.toLowerCase()
            .includes("please wait a few minutes"))
    );

  if (shouldTryThreadsNet) {
    writeRuntimeDebug("findPost:postPageQuery:fallbackHost", {
      postID,
      fromHost: primaryResult?.host,
      toHost: "www.threads.net",
    });

    const fallbackResult = await executeThreadsPostPageQuery(
      postID,
      threadID,
      "www.threads.net",
      authorization,
      cookieHeader,
      deadline
    );

    if (
      fallbackResult?.responseJson &&
      hasPostData(fallbackResult.responseJson)
    ) {
      return fallbackResult.responseJson;
    }
  }

  if (!authorization && !cookieHeader && primaryResult?.status === 401) {
    anonymousQueryBlockedUntil = Date.now() + ANONYMOUS_QUERY_BLOCKED_MS;
    writeRuntimeDebug("findPost:postPageQuery:anonymousBlocked", {postID});
  }

  return primaryResult?.responseJson;
}

async function fetchThreadsPostPageQueryWithRetries({
  postCode,
  postID,
  threadID,
  authorization,
  cookieHeader,
  step,
  deadline,
}: {
  postCode: string;
  postID: string;
  threadID: string;
  authorization?: string;
  cookieHeader?: string;
  step: string;
  deadline?: Deadline;
}): Promise<any | undefined> {
  let lastResponse: any;

  // 如果提供了 cookieHeader 但沒有 authorization，將 cookieHeader 作為 credentials 使用
  const effectiveCookieHeader = cookieHeader ||
    (authorization?.startsWith("COOKIE:") ? authorization.substring(7) : undefined);

  const effectiveAuth = authorization?.startsWith("COOKIE:") ? undefined : authorization;

  for (let attempt = 1; attempt <= THREADS_POST_PAGE_MAX_ATTEMPTS; attempt++) {
    lastResponse = await fetchThreadsPostPageQuery(postID, threadID, effectiveAuth, effectiveCookieHeader, deadline);
    const hasData = hasPostData(lastResponse);
    const hasModernData = hasModernPostData(lastResponse, postCode);

    writeRuntimeDebug(step, {
      post: postCode,
      attempt,
      hasPostData: hasData,
      hasModernPostData: hasModernData,
      hasErrors: Array.isArray(lastResponse?.errors),
      hasCookieHeader: Boolean(effectiveCookieHeader),
      hasAuthorization: Boolean(effectiveAuth),
    });

    if (hasData && hasModernData) {
      return lastResponse;
    }
  }

  return lastResponse;
}

async function fetchThreadsLegacyPostQuery(
  postID: string,
  authorization?: string,
  deadline?: Deadline
): Promise<any> {
  const finalFormBody = encodeFormBody({
    variables: getLegacyPostVariables(postID),
    doc_id: THREADS_LEGACY_POST_DOC_ID,
    lsd: THREADS_DEFAULT_LSD,
  });

  const fetchThreadsAPI = await fetch("https://www.threads.com/api/graphql", {
    agent: THREADS_HTTPS_AGENT,
    method: "POST",
    signal: signalFor(deadline, LEGACY_QUERY_MS),
    headers: {
      "Sec-Fetch-Mode": "cors",
      "Sec-Fetch-Site": "same-origin",
      "User-Agent": THREADS_BROWSER_USER_AGENT,
      "X-Fb-Lsd": THREADS_DEFAULT_LSD,
      "X-Ig-App-Id": THREADS_APP_ID,
      "Content-Type": "application/x-www-form-urlencoded",
      ...(authorization ? {Authorization: authorization} : {}),
    },
    body: finalFormBody,
  });

  const responseJson: any = await fetchThreadsAPI.json();
  const errorMessage = responseJson?.errors?.[0]?.message;
  if (
    !authorization &&
    typeof errorMessage === "string" &&
    errorMessage.includes("limit exceeded")
  ) {
    legacyRateLimitedUntil = Date.now() + LEGACY_RATE_LIMIT_COOLDOWN_MS;
    writeRuntimeDebug("findPost:legacyQuery:rateLimited", {postID});
  }
  return responseJson;
}

function formatStatsLine(
  likeCount: number,
  replyCount: number,
  repostCount: number,
  sendCount: number
) {
  return [
    `❤️ ${formatNumber(likeCount)}`,
    `💬 ${formatNumber(replyCount)}`,
    `🔄 ${formatNumber(repostCount)}`,
    `✈️ ${formatNumber(sendCount)}`,
  ].join("   ");
}

function escapeDiscordSpoilerText(text: string): string {
  return text.replace(/\|\|/g, "\\|\\|");
}

function getFragmentText(fragment: any): string {
  if (typeof fragment?.plaintext === "string") return fragment.plaintext;
  if (typeof fragment?.linkified_web_url === "string") {
    return fragment.linkified_web_url;
  }
  if (typeof fragment?.linkified_in_app_url === "string") {
    return fragment.linkified_in_app_url;
  }

  const mentionUsername = fragment?.mention_fragment?.mentioned_user?.username ||
    fragment?.mention_fragment?.username;
  if (typeof mentionUsername === "string" && mentionUsername) {
    return `@${mentionUsername}`;
  }

  const linkUrl = fragment?.link_fragment?.uri || fragment?.link_fragment?.url;
  if (typeof linkUrl === "string") return linkUrl;

  const tagName = fragment?.tag_fragment?.display_name;
  if (typeof tagName === "string") return tagName;

  return "";
}

function buildCaptionFromFragments(post: any, emojis: InlineEmojiProps[] = []): string {
  const fragments = post?.text_post_app_info?.text_fragments?.fragments;
  if (!Array.isArray(fragments) || fragments.length === 0) {
    // Escape literal || everywhere so the only unescaped markers in the
    // caption are the spoiler delimiters written below.
    return escapeDiscordSpoilerText(post?.caption?.text || "");
  }

  let offset = 0;
  return fragments
    .map((fragment: any) => {
      const emoji = readInlineEmoji(fragment);
      const text = getFragmentText(fragment) || (emoji ? "□" : "");
      if (!text) return "";
      const literal = escapeDiscordSpoilerText(text);
      const wrapper = fragment?.styling_info?.is_spoiler === true ? "||" : "";
      if (emoji) emojis.push({...emoji, offset: offset + wrapper.length, length: literal.length});
      const result = wrapper + literal + wrapper;
      offset += result.length;
      return result;
    })
    .join("");
}

function hasModernPostData(responseJson: any, postCode: string): boolean {
  const threadItems = responseJson?.data?.data?.edges?.[0]?.node?.thread_items;
  if (!Array.isArray(threadItems)) return false;

  const postObj = threadItems.find((item: any) => item?.post?.code === postCode);
  const postAppInfo = postObj?.post?.text_post_app_info;
  if (!postAppInfo || typeof postAppInfo !== "object") return false;

  return (
    Object.prototype.hasOwnProperty.call(postAppInfo, "repost_count") ||
    Object.prototype.hasOwnProperty.call(postAppInfo, "reshare_count") ||
    Array.isArray(postAppInfo?.text_fragments?.fragments)
  );
}

export function hasCustomLikeMetadata(response: any, postCode: string): boolean {
  const normalized = normalizeThreadsPostResponse(response);
  const info = normalized?.data?.data?.edges?.[0]?.node?.thread_items
    ?.find((item: any) => item?.post?.code === postCode)?.post?.text_post_app_info;
  // null is a known ordinary heart; absent means the query omitted the field.
  return Boolean(info && Object.prototype.hasOwnProperty.call(info, "custom_like"));
}

export async function enrichPostPoll(
  responseJson: any,
  postCode: string,
  fetchAuthenticated?: () => Promise<any>
): Promise<any> {
  const getPoll = (response: any) => readPoll(
    response?.data?.data?.edges?.[0]?.node?.thread_items
      ?.find((item: any) => item?.post?.code === postCode)
      ?.post?.caption_add_on?.poll
  );
  const poll = getPoll(responseJson);
  if (!poll || poll.options.length > 0 || !fetchAuthenticated) return responseJson;

  // Logged-out Threads responses can include a poll with null tallies.
  // Use the existing authenticated query once, preserving the base on failure.
  try {
    const authenticated = await fetchAuthenticated();
    if (hasModernPostData(authenticated, postCode) && getPoll(authenticated)?.options.length) {
      return authenticated;
    }
  } catch {
    // The available caption/media still make a useful preview.
  }
  return responseJson;
}

type QueryOutcome = {
  source: "direct" | "legacy";
  result: any;
  hasData: boolean;
};

// After a deadline miss, keep listening for the late upstream result and
// backfill the post cache so Discord's re-crawl of the same link hits.
function salvageLateResult(
  post: string,
  postID: string,
  directQueryPromise: Promise<QueryOutcome>,
  legacyQueryPromise: Promise<QueryOutcome>
) {
  const trySalvage = (outcome: QueryOutcome | null) => {
    if (!outcome?.hasData) return false;
    const content = buildContentFromResponse(outcome.result, post, postID);
    if (!content) return false;

    const existing = findPostCache.get(post);
    if (
      !existing || existing.value === false ||
      ((existing.value.poll?.options.length ?? 0) === 0 && Boolean(content.poll?.options.length))
    ) {
      setPostCache(post, content);
      writeRuntimeDebug("findPost:salvage:cached", {
        post,
        source: outcome.source,
      });
    }
    return true;
  };

  void (async () => {
    const direct = await directQueryPromise.catch(() => null);
    if (trySalvage(direct)) return;
    const legacy = await legacyQueryPromise.catch(() => null);
    trySalvage(legacy);
  })();
}

async function loadPost(post: string): Promise<Omit<ContentProps, "userAgent"> | false> {
  const deadline = new Deadline(TOTAL_BUDGET_MS);
  writeRuntimeDebug("findPost:start", {post});
  // Credit to threads-api for this snippet
  const threadID = normalizeThreadsPostCode(post);
  const postID = encodeThreadsPostCode(threadID);
  writeRuntimeDebug("findPost:postID", {
    post,
    postID,
    threadID,
  });

  // 首先嘗試獲取登入 cookie
  const loginCookieHeader = await Promise.race([
    getLoginCookieHeader(),
    new Promise<string | undefined>(resolve => setTimeout(() => resolve(undefined), 2000))
  ]);
  writeRuntimeDebug("findPost:loginCookie", {post, hasCookie: Boolean(loginCookieHeader)});

  // OPTIMIZATION: Start both directQuery and legacyQuery in parallel
  // Legacy query is often faster (~1-2s) vs directQuery (~5-8s)
  // We'll use whichever returns first with valid data
  writeRuntimeDebug("findPost:parallelQuery:start", {post});

  let directSettled: QueryOutcome | null = null;
  let legacySettled: QueryOutcome | null = null;

  const directQueryPromise: Promise<QueryOutcome> = (async () => {
    const skipAnonymous =
      Boolean(loginCookieHeader) && Date.now() < anonymousQueryBlockedUntil;
    if (skipAnonymous) {
      writeRuntimeDebug("findPost:directQuery:skipAnonymous", {post});
    }
    const anonymousResult = skipAnonymous
      ? undefined
      : await fetchThreadsPostPageQueryWithRetries({
          postCode: post,
          postID,
          threadID,
          step: "findPost:directQuery:attempt",
          deadline,
        });

    if (
      hasPostData(anonymousResult) &&
      hasModernPostData(anonymousResult, post) &&
      (!loginCookieHeader || hasCustomLikeMetadata(anonymousResult, post))
    ) {
      // Keep the anonymous post available if poll enrichment outlives the deadline.
      directSettled = {source: "direct", result: anonymousResult, hasData: true};
      return {
        source: "direct" as const,
        result: await enrichPostPoll(
          anonymousResult,
          post,
          !deadline.expired()
            ? async () => {
                const credential = loginCookieHeader ? undefined : await login();
                if (deadline.expired() || (!loginCookieHeader && !credential)) return;
                const token = credential ? credential.token : undefined;
                const cookieHeader = loginCookieHeader || (token?.startsWith("COOKIE:")
                  ? await getLoginCookieHeader()
                  : undefined);
                if (!cookieHeader && !token?.startsWith("Bearer ")) return;
                return fetchThreadsPostPageQueryWithRetries({
                  postCode: post,
                  postID,
                  threadID,
                  cookieHeader,
                  authorization: token?.startsWith("Bearer ") ? token : undefined,
                  step: "findPost:pollWithAuth:attempt",
                  deadline,
                });
              }
            : undefined
        ),
        hasData: true,
      };
    }

    if (loginCookieHeader && !deadline.expired()) {
      const cookieResult = await fetchThreadsPostPageQueryWithRetries({
        postCode: post,
        postID,
        threadID,
        cookieHeader: loginCookieHeader,
        step: "findPost:directQueryWithCookie:attempt",
        deadline,
      });

      return {
        source: "direct" as const,
        result: hasPostData(cookieResult) ? cookieResult : anonymousResult,
        hasData:
          (hasPostData(cookieResult) && hasModernPostData(cookieResult, post)) ||
          (hasPostData(anonymousResult) && hasModernPostData(anonymousResult, post)),
      };
    }

    return {
      source: "direct" as const,
      result: anonymousResult,
      hasData: false,
    };
  })().catch(err => {
    writeRuntimeDebug("findPost:directQuery:error", {
      post,
      message: err.message,
    });
    return {source: "direct" as const, result: null, hasData: false};
  });

  const legacyRateLimited = Date.now() < legacyRateLimitedUntil;
  if (legacyRateLimited) {
    writeRuntimeDebug("findPost:legacyQuery:skipRateLimited", {post});
  }
  const legacyQueryPromise: Promise<QueryOutcome> = (
    legacyRateLimited
      ? Promise.resolve(null)
      : fetchThreadsLegacyPostQuery(postID, undefined, deadline)
  ).then(result => ({
    source: 'legacy' as const,
    result,
    hasData: hasPostData(result)
  })).catch(err => {
    writeRuntimeDebug("findPost:legacyQuery:error", {post, message: err.message});
    return {source: 'legacy' as const, result: null, hasData: false};
  });

  // Track settled results so the deadline path can read them synchronously
  // instead of awaiting the still-pending promises (the old bug).
  directQueryPromise.then(outcome => { directSettled = outcome; });
  legacyQueryPromise.then(outcome => { legacySettled = outcome; });

  // Direct is strictly preferred (legacy lacks spoiler fragments and
  // repost/send counts), so return the moment direct succeeds and only
  // fall back to legacy when direct has definitively failed.
  const selectionPromise = (async (): Promise<QueryOutcome> => {
    const direct = await directQueryPromise;
    if (direct.hasData) return direct;
    const legacy = await legacyQueryPromise;
    if (legacy.hasData) return legacy;
    return direct;
  })();

  const deadlinePromise = new Promise<never>((_, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Parallel query deadline")),
      deadline.remaining()
    );
    timer.unref();
    // Don't keep the timer pending after selection settles.
    selectionPromise.finally(() => clearTimeout(timer)).catch(() => {});
  });

  let fetchThreadsAPIJson: any = null;
  let usedSource = 'none';

  try {
    const winner = await Promise.race([selectionPromise, deadlinePromise]);

    fetchThreadsAPIJson = winner.result;
    usedSource = winner.source;
    writeRuntimeDebug("findPost:parallelQuery:winner", {post, source: winner.source, hasData: winner.hasData});

    // If direct won but doesn't have modern data, try to get login cookie and retry
    if (winner.source === 'direct' && !winner.hasData && !deadline.expired()) {
      // Try to use login cookie for authorized request
      try {
        const newToken = await Promise.race([
          login(),
          new Promise<false>(resolve => setTimeout(() => resolve(false), 3000))
        ]);
        if (newToken && newToken.token) {
          // Check if it's a cookie-based login
          if (newToken.token.startsWith("COOKIE:")) {
            const cookieJson = newToken.token.substring(7);
            const cookies = JSON.parse(cookieJson);
            const cookieHeader = Object.entries(cookies)
              .map(([key, value]) => `${key}=${value}`)
              .join("; ");

            const authResult = await fetchThreadsPostPageQueryWithRetries({
              postCode: post,
              postID,
              threadID,
              cookieHeader: cookieHeader,
              step: "findPost:loginCookieFallback:attempt",
              deadline,
            });
            if (hasPostData(authResult) && hasModernPostData(authResult, post)) {
              fetchThreadsAPIJson = authResult;
              usedSource = 'direct+cookie';
            }
          } else {
            // Legacy token-based login
            const authResult = await fetchThreadsPostPageQueryWithRetries({
              postCode: post,
              postID,
              threadID,
              authorization: newToken.token,
              step: "findPost:loginFallback:attempt",
              deadline,
            });
            if (hasPostData(authResult) && hasModernPostData(authResult, post)) {
              fetchThreadsAPIJson = authResult;
              usedSource = 'direct+login';
            }
          }
        }
      } catch {
        // Ignore login errors, use what we have
      }
    }
  } catch (timeoutErr) {
    // Deadline hit — read whatever has settled WITHOUT awaiting the
    // still-pending promises, so the response returns on time.
    writeRuntimeDebug("findPost:parallelQuery:timeout", {
      post,
      timeoutMs: TOTAL_BUDGET_MS,
      directSettled: Boolean(directSettled),
      legacySettled: Boolean(legacySettled),
    });

    // Explicit annotation: TS narrows the outer lets to null because the
    // assignments happen inside .then callbacks it can't see.
    const direct = directSettled as QueryOutcome | null;
    const legacy = legacySettled as QueryOutcome | null;
    salvageLateResult(post, postID, directQueryPromise, legacyQueryPromise);

    if (direct?.hasData) {
      fetchThreadsAPIJson = direct.result;
      usedSource = 'direct';
    } else if (legacy?.hasData) {
      fetchThreadsAPIJson = legacy.result;
      usedSource = 'legacy';
    } else {
      // No usable data before the deadline — let the still-running queries
      // finish in the background and backfill the cache for the re-crawl.
      fetchThreadsAPIJson = direct?.result || legacy?.result || null;
      usedSource = direct?.result ? 'direct' : 'legacy';
      if (!fetchThreadsAPIJson) {
        return false;
      }
    }
  }

  writeRuntimeDebug("findPost:queryComplete", {post, source: usedSource, hasData: hasPostData(fetchThreadsAPIJson)});

  writeRuntimeDebug("findPost:responseValidation:start", {post});
  if (!fetchThreadsAPIJson) return false;
  if (fetchThreadsAPIJson.errors && fetchThreadsAPIJson.errors.length > 0) {
    if (
      fetchThreadsAPIJson.errors[0].summary == "Not Logged In" ||
      fetchThreadsAPIJson.errors[0].summary == "Not Found" ||
      (fetchThreadsAPIJson.errors[0].message &&
        fetchThreadsAPIJson.errors[0].message.includes("limit exceeded"))
    ) {
      // Past the deadline the response is already late; another round trip
      // only delays the failure.
      if (deadline.expired()) return false;
      let fetchWithAuth: any;
      let generalFetchAuthErr = false;
      try {
        let newToken = await login();
        // Only a bearer token fits the legacy query's Authorization header.
        // A cookie credential was already tried by the direct query, and
        // refreshing it just re-applies the same cookie.
        if (newToken == false || !newToken.token.startsWith("Bearer ")) {
          return false;
        } else {
          fetchWithAuth = await fetchThreadsLegacyPostQuery(
            postID,
            newToken.token,
            deadline
          );
          fetchThreadsAPIJson = fetchWithAuth;
        }
      } catch (e) {
        generalFetchAuthErr = true;
      }

      if (
        (fetchThreadsAPIJson?.errors && fetchThreadsAPIJson.errors.length > 0) ||
        generalFetchAuthErr
      ) {
        if (
          fetchThreadsAPIJson?.errors?.[0]?.summary == "Not Logged In" ||
          fetchThreadsAPIJson?.errors?.[0]?.api_error_code == 368 || // you're temporarily blocked error code
          (fetchThreadsAPIJson?.errors?.[0]?.message &&
            fetchThreadsAPIJson.errors[0].message.includes("limit exceeded")) ||
          generalFetchAuthErr
        ) {
          console.log(
            `Error using token. Requesting new token... ${new Date().toLocaleString()} ${post}`
          );
          let tokenRefresh = await refreshToken();
          if (tokenRefresh == false) return false;
        }
      }
    } else {
      return false;
    }
  } else if (!fetchThreadsAPIJson.data) {
    return false;
  }

  return buildContentFromResponse(fetchThreadsAPIJson, post, postID);
}

export function buildContentFromResponse(
  fetchThreadsAPIJson: any,
  post: string,
  postID: string
): Omit<ContentProps, "userAgent"> | false {
  fetchThreadsAPIJson = normalizeThreadsPostResponse(fetchThreadsAPIJson);
  /* Handle Post Finding */
  writeRuntimeDebug("findPost:postProcessing:start", {post});
  const thread_items =
    fetchThreadsAPIJson?.data?.data?.edges?.[0]?.node?.thread_items;
  if (!Array.isArray(thread_items)) return false;
  const postIndex = thread_items.findIndex((item: any) => item?.post?.code === post);
  writeRuntimeDebug("findPost:postProcessing:index", {
    post,
    threadItemCount: Array.isArray(thread_items) ? thread_items.length : -1,
    postIndex,
  });
  if (postIndex === -1) return false;
  const postObj = thread_items[postIndex];
  const postAppInfo = postObj.post.text_post_app_info || {};
  const customLike = readCustomLike(postAppInfo.custom_like);
  writeRuntimeDebug("findPost:customLike", {
    post,
    hasMetadata: Object.prototype.hasOwnProperty.call(postAppInfo, "custom_like"),
    hasCustomLike: Boolean(customLike),
    customLikeType: typeof postAppInfo.custom_like?.type === "string"
      ? postAppInfo.custom_like.type : undefined,
    hasStickerUrl: typeof postAppInfo.custom_like?.sticker_url === "string",
  });
  const publishedTime =
    typeof postObj.post.taken_at === "number"
      ? new Date(postObj.post.taken_at * 1000).toISOString()
      : undefined;
  const likeCount = getCount(postObj.post.like_count);
  const replyCount = getCount(postAppInfo.direct_reply_count);
  const repostCount = getCount(
    postAppInfo.repost_count,
    postObj.post.repost_count,
    postAppInfo.share_info?.repost_count
  );
  const sendCount = getCount(
    postAppInfo.reshare_count,
    postObj.post.reshare_count,
    postAppInfo.share_info?.reshare_count,
    postAppInfo.share_count,
    postObj.post.share_count,
    postAppInfo.send_count,
    postObj.post.send_count,
    postAppInfo.forward_count,
    postObj.post.forward_count
  );
  const statsLine = formatStatsLine(
    likeCount,
    replyCount,
    repostCount,
    sendCount
  );

  /* Handle Captions */
  const emojis: InlineEmojiProps[] = [];
  const textAttachmentEmojis: InlineEmojiProps[] = [];
  const caption = buildCaptionFromFragments(postObj.post, emojis);
  const rawReplyUsername = postAppInfo.reply_to_author?.username ||
    (postIndex > 0 ? thread_items[postIndex - 1]?.post?.user?.username : undefined);
  const replyToUsername = typeof rawReplyUsername === "string"
    ? normalizeThreadsUsername(rawReplyUsername) : undefined;
  const description = replyToUsername
    ? `⤴️ 正在回覆 @${replyToUsername}\n\n${caption}` : caption;
  const topicTag = typeof postAppInfo.tag_header?.display_name === "string"
    ? postAppInfo.tag_header.display_name.trim() || undefined : undefined;
  const textAttachment = buildCaptionFromFragments({
    text_post_app_info: postAppInfo.snippet_attachment_info,
  }, textAttachmentEmojis) || undefined;
  const mediaInfo = (item: any, position = 0) => ({
    position,
    spoiler: postAppInfo.is_spoiler_media === true ||
      item?.text_post_app_info?.is_spoiler_media === true,
    description: typeof item?.accessibility_caption === "string"
      ? item.accessibility_caption : undefined,
  });

  /* Setup oEmbed */
  let oembedStat = statsLine;

  /* Handle Images */
  let images;
  let vidData: VideoProps[] = [];
  let imgType = "";
  let hasReel = false;
  if (postObj.post.carousel_media && postObj.post.carousel_media.length > 0) {
    images = postObj.post.carousel_media
      .map((item: any, position: number) => {
        const previewCandidate = item.image_versions2?.candidates?.[0];
        const primaryVideo = item.video_versions?.[0];

        if (primaryVideo) {
          vidData.push({
            ...mediaInfo(item, position),
            url: primaryVideo.url,
            type: "instagram",
            previewUrl: previewCandidate?.url,
            width:
              primaryVideo.width ||
              previewCandidate?.width ||
              item.original_width,
            height:
              primaryVideo.height ||
              previewCandidate?.height ||
              item.original_height,
          });
          return;
        }

        if (!previewCandidate?.url) return;
        return {
          url: previewCandidate.url,
          ...mediaInfo(item, position),
        };
      })
      .filter((item: ImageProps | undefined): item is ImageProps =>
        Boolean(item?.url)
      );
    imgType = "carousel";
  } else if (postObj.post.image_versions2?.candidates?.length > 0) {
    // Prefer media attached to the Threads post over an external link preview.
    // A post can contain both an uploaded image and a link (for example, an X
    // post URL); the link preview is not the post's primary media.
    images = [
      {
        url: postObj.post.image_versions2.candidates[0].url,
        ...mediaInfo(postObj.post),
      },
    ];
    imgType = "carousel";
  } else if (
    postAppInfo.link_preview_attachment &&
    postAppInfo.link_preview_attachment.image_url
  ) {
    if (
      postAppInfo.link_preview_attachment.url &&
      postAppInfo.link_preview_attachment.url.includes(
        "instagram.com/reel"
      )
    )
      hasReel = true;
    else {
      images = [
        {
          url: postAppInfo.link_preview_attachment.image_url,
          ...mediaInfo(postObj.post),
        },
      ];
      imgType = "carousel";
    }
  } else {
    images = [
      {
        url: postObj.post.user.profile_pic_url,
      },
    ];
    imgType = "single";
  }
  if (hasReel) {
    let reelId = postAppInfo.link_preview_attachment.url
      .split("/reel/")[1]
      .split("/")[0];
    if (reelId) {
      vidData.push({
        ...mediaInfo(postObj.post),
        url: `https://d.ddinstagram.com/reel/${reelId}/`,
        type: "ddinstagram",
        previewUrl: postAppInfo.link_preview_attachment.image_url,
      });
    }
  }

  /* Handle Videos */
  let video: VideoProps[] = [];
  if (postObj.post.video_versions || vidData.length >= 1) {
    if (vidData.length > 0) {
      video = vidData;
    } else {
      if (postObj.post.video_versions.length > 0) {
        const previewCandidate = postObj.post.image_versions2?.candidates?.[0];
        const primaryVideo = postObj.post.video_versions[0];
        video = [
          {
            ...mediaInfo(postObj.post),
            url: primaryVideo.url,
            type: "instagram",
            previewUrl: previewCandidate?.url,
            width:
              primaryVideo.width ||
              previewCandidate?.width ||
              postObj.post.original_width,
            height:
              primaryVideo.height ||
              previewCandidate?.height ||
              postObj.post.original_height,
          },
        ];
      }
    }
  }

  /* Handle Quote Repost Posts */
  let quotedPost: QuotedPostProps = {
    username: "",
    caption: "",
    quoted: false,
  };
  if (postAppInfo.share_info?.quoted_post != null) {
    const quoted = postAppInfo.share_info.quoted_post;
    const quotedEmojis: InlineEmojiProps[] = [];
    quotedPost = {
      username: normalizeThreadsUsername(
        quoted.user?.username || ""
      ),
      post: typeof quoted.code === "string" ? quoted.code : undefined,
      caption: buildCaptionFromFragments(quoted, quotedEmojis),
      emojis: quotedEmojis,
      poll: readPoll(quoted.caption_add_on?.poll),
      quoted: true,
    };
  }

  const username = normalizeThreadsUsername(postObj.post.user.username);
  const authorName = formatThreadsAuthorName(
    postObj.post.user.full_name,
    username
  );

  let returnJson = {
    customLike,
    description,
    caption,
    replyToUsername,
    topicTag,
    textAttachment,
    emojis,
    textAttachmentEmojis,
    title: authorName,
    images,
    post,
    postId: postID,
    username,
    publishedTime,
    imageType: imgType,
    video,
    oembedStat,
    likeCount,
    replyCount,
    repostCount,
    sendCount,
    authorName,
    authorDisplayName: postObj.post.user.full_name || username,
    isVerified: postObj.post.user.is_verified === true,
    isFederated: typeof postObj.post.user.text_post_app_has_fediverse_enabled === "boolean"
      ? postObj.post.user.text_post_app_has_fediverse_enabled : undefined,
    authorUrl: `https://www.threads.com/@${username}`,
    authorIcon: postObj.post.user.profile_pic_url,
    footerName: "Threads",
    footerIcon: THREADS_ICON_URL,
    quotedPost,
    poll: readPoll(postObj.post.caption_add_on?.poll),
  };

  return returnJson;
}

function setPostCache(
  normalizedPost: string,
  value: Omit<ContentProps, "userAgent"> | false
) {
  const ttl =
    value === false ? POST_CACHE_FAILURE_TTL_MS : POST_CACHE_SUCCESS_TTL_MS;
  // Delete-then-set refreshes insertion order so eviction drops the oldest.
  findPostCache.delete(normalizedPost);
  findPostCache.set(normalizedPost, {
    expiresAt: Date.now() + ttl,
    value,
  });
  evictOldestEntries(findPostCache, MAX_POST_CACHE_ENTRIES);
}

async function findPost({
  post,
  userAgent,
}: {
  post: string;
  userAgent: string;
}) {
  const startedAt = Date.now();
  const withAuthorStatus = (content: Omit<ContentProps, "userAgent">) => enrichFediverseStatus(
    {...content, userAgent}, resolveFediverse,
    Math.max(0, TOTAL_BUDGET_MS - (Date.now() - startedAt))
  );
  const normalizedPost = normalizeThreadsPostCode(post);
  const cachedPost = findPostCache.get(normalizedPost);
  const now = Date.now();

  if (cachedPost && cachedPost.expiresAt > now) {
    if (!cachedPost.value) return false;
    return withAuthorStatus(cachedPost.value);
  }

  const inflightPost = findPostInflight.get(normalizedPost);
  if (inflightPost) {
    const result = await inflightPost;
    if (!result) return false;
    return withAuthorStatus(result);
  }

  const request = loadPost(normalizedPost)
    .then(result => {
      setPostCache(normalizedPost, result);
      return result;
    })
    .finally(() => {
      findPostInflight.delete(normalizedPost);
    });

  findPostInflight.set(normalizedPost, request);

  const result = await request;
  console.log(
    `[findPost] ${normalizedPost} fetched in ${Date.now() - startedAt}ms ` +
      `(${result ? "ok" : "failed"})`
  );
  if (!result) return false;

  return withAuthorStatus(result);
}

export default findPost;

async function getLoginCookieHeader(): Promise<string | undefined> {
  if (
    loginCookieCache &&
    Date.now() - loginCookieCache.fetchedAt < LOGIN_COOKIE_CACHE_MS
  ) {
    return loginCookieCache.header;
  }

  try {
    const result = await login();
    let header: string | undefined;
    if (result && result.token && result.token.startsWith("COOKIE:")) {
      const cookieJson = result.token.substring(7);
      const cookies = JSON.parse(cookieJson);
      header = Object.entries(cookies)
        .map(([key, value]) => `${key}=${value}`)
        .join("; ");
    }
    loginCookieCache = {header, fetchedAt: Date.now()};
    return header;
  } catch {
    // 忽略錯誤
  }
  return undefined;
}
