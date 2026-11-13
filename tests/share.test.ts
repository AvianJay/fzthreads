import assert from "node:assert/strict";
import {test} from "node:test";
import {once} from "node:events";
import {AddressInfo} from "node:net";
import express from "express";
import fetch, {Response, RequestInit, Headers} from "node-fetch";
import {createPostsRouter} from "../src/controllers/posts";
import {createThreadsShareResolver} from "../src/utils/fetch/resolveShare";
import {HttpError} from "../src/utils/utils";

const postCode = "DfoPJcggUqj";
const canonical = `https://www.threads.com/@ppi_igg0212/post/${postCode}?xmt=tracking`;
const cookie = "sessionid=test-only-session";

function setup(responses: (Response | Error)[], getCookieHeader = async (): Promise<string | undefined> => undefined) {
  const calls: {url: string; init: RequestInit}[] = [];
  const warnings: Record<string, unknown>[] = [];
  let time = 0;
  const resolve = createThreadsShareResolver({
    fetch: (async (url, init) => {
      calls.push({url: String(url), init: init!});
      const response = responses.shift();
      if (response instanceof Error) throw response;
      assert.ok(response, "Unexpected upstream request");
      return response;
    }) as typeof fetch,
    getCookieHeader, warn: details => warnings.push(details), now: () => time,
  });
  return {resolve, calls, warnings, advance: (ms: number) => {time += ms;}};
}

function redirect(location = canonical): Response {
  return new Response(null, {status: 302, headers: {Location: location}});
}

test("share resolution reads the first canonical Location without fetching the gated post", async () => {
  const f = setup([redirect()]);
  assert.equal(await f.resolve("BAc7cjse29", "Discordbot/2.0"), postCode);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].init.method, "HEAD");
  assert.equal(f.calls[0].init.redirect, "manual");
  assert.equal(new Headers(f.calls[0].init.headers).get("user-agent"), "Discordbot/2.0");
  assert.equal(f.warnings.length, 0);
});

test("429 anonymous requests retry with configured cookies and share a success cache", async () => {
  const f = setup([new Response(null, {status: 429}), redirect()], async () => cookie);
  assert.deepEqual(await Promise.all([
    f.resolve("BAc7cjse29", "Discordbot/2.0"), f.resolve("BAc7cjse29", "Browser"),
  ]), [postCode, postCode]);
  assert.equal(f.calls.length, 2);
  assert.equal(new Headers(f.calls[0].init.headers).get("cookie"), null);
  assert.equal(new Headers(f.calls[1].init.headers).get("cookie"), cookie);
  assert.equal(f.calls[0].init.signal, f.calls[1].init.signal, "Both attempts share one deadline");
  assert.equal(await f.resolve("BAc7cjse29", "Browser"), postCode);
  assert.equal(f.calls.length, 2);
  assert.equal(f.warnings.length, 0);
});

test("safe relative/legacy redirects are followed manually", async () => {
  const f = setup([redirect("https://www.threads.net/share/old/"), redirect(`/t/${postCode}/?other=1`)]);
  assert.equal(await f.resolve("BAc7cjse29", ""), postCode);
  assert.equal(f.calls.length, 2);
});

test("credentials never follow unsafe redirects or appear in warnings", async () => {
  for (const location of [
    "https://evil.example/t/post", "http://www.threads.com/t/post",
    "https://www.threads.com.evil.example/t/post", "https://www.threads.com:8443/t/post",
    "https://user:password@www.threads.com/t/post",
  ]) {
    const f = setup([new Response(null, {status: 429}), redirect(location)], async () => cookie);
    assert.equal(await f.resolve("BAc7cjse29", ""), undefined);
    assert.equal(f.calls.length, 2);
    assert.equal(f.warnings[0].reason, "unsafe_redirect");
    assert.doesNotMatch(JSON.stringify(f.warnings), /test-only-session|evil|password/);
  }
});

test("failed resolutions log safe status/reason once and retry after the failure cache expires", async () => {
  const f = setup([new Response(null, {status: 429}), redirect()]);
  assert.equal(await f.resolve("BAc7cjse29", ""), undefined);
  assert.deepEqual(f.warnings, [{shareCode: "BAc7cjse29", status: 429, hasCookie: false, reason: "upstream_http_error"}]);
  assert.equal(await f.resolve("BAc7cjse29", ""), undefined);
  assert.equal(f.calls.length, 1);
  f.advance(60001);
  assert.equal(await f.resolve("BAc7cjse29", ""), postCode);
});

test("network exceptions do not expose their messages", async () => {
  const f = setup([new Error(`Request failed with cookie ${cookie}`)]);
  assert.equal(await f.resolve("BAc7cjse29", ""), undefined);
  assert.equal(f.warnings[0].reason, "request_error");
  assert.doesNotMatch(JSON.stringify(f.warnings), /sessionid|test-only-session/);
});

test("invalid share codes never trigger a request or credential load", async () => {
  const f = setup([], async () => {throw new Error("Should not load credentials");});
  for (const share of ["", "../post", "hello?cookie=secret", "with space"]) {
    assert.equal(await f.resolve(share, ""), undefined);
  }
  assert.equal(f.calls.length, 0);
});

test("redirect loops are bounded and never reach arbitrary URLs", async () => {
  const f = setup(Array.from({length: 10}, () => redirect("/share/loop/")));
  assert.equal(await f.resolve("BAc7cjse29", ""), undefined);
  assert.equal(f.calls.length, 10);
  assert.equal(f.warnings[0].reason, "redirect_limit");
});

test("anonymous and authenticated requests share a single timeout budget", async () => {
  const warnings: Record<string, unknown>[] = [];
  let calls = 0;
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    const resolve = createThreadsShareResolver({
      timeoutMs: 25, getCookieHeader: async () => cookie, warn: value => warnings.push(value),
      fetch: (async (_url, init) => {
        if (++calls === 1) return new Response(null, {status: 429});
        return await new Promise<Response>((_resolve, reject) => {
          init!.signal!.addEventListener("abort", () => reject(new Error(cookie)), {once: true});
        });
      }) as typeof fetch,
    });
    assert.equal(await resolve("BAc7cjse29", ""), undefined);
    assert.equal(calls, 2);
    assert.equal(warnings[0].reason, "timeout");
    assert.doesNotMatch(JSON.stringify(warnings), /test-only-session/);
  } finally {
    clearTimeout(keepAlive);
  }
});

test("share preload errors identify the failing stage without leaking raw errors", async t => {
  const warnings: unknown[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => warnings.push(args));
  const app = express();
  app.use(createPostsRouter({
    resolveShare: async share => {
      if (share === "unresolved") throw new Error(cookie);
      return postCode;
    },
    findPost: async () => {throw new Error(cookie);},
  }));
  app.use((error: HttpError, _req: express.Request, res: express.Response, _next: express.NextFunction) =>
    res.status(error.statusCode).json({message: error.errMessage}));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const [share, message] of [
    ["unresolved", "Unable to resolve Threads share link"],
    ["BAc7cjse29", "Unable to fetch Threads post"],
  ]) {
    const response = await fetch(`${origin}/share/${share}/preload`);
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), {message});
    const fallback = await fetch(`${origin}/share/${share}`, {redirect: "manual"});
    assert.equal(fallback.status, 302);
  }
  assert.match(JSON.stringify(warnings), /fetch_post/);
  assert.doesNotMatch(JSON.stringify(warnings), /test-only-session/);
});
