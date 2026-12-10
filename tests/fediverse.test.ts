/// <reference path="../src/types/application.d.ts" />
import assert from "node:assert/strict";
import {test} from "node:test";
import fetch, {Headers, RequestInit, Response} from "node-fetch";
import {createFediverseResolver, enrichFediverseStatus} from "../src/utils/fetch/fediverse";
import {buildContentFromResponse} from "../src/utils/fetch/findPost";
import {createUserFinder} from "../src/utils/fetch/findUser";
import renderSeo from "../src/utils/renderSeo";

const username = "teacherli_snownews";
const code = "DfrvjpyEXBz";
const badge = "<:fediverse:1564218539814944908>";
// Public WebFinger identity observed for the reported account; no session data.
const identity = {
  subject: `acct:${username}@threads.net`,
  links: [
    {href: "https://threads.net/ap/users/17841478549475080/", rel: "self", type: "application/activity+json"},
    {href: `https://www.threads.net/@${username}`, rel: "http://webfinger.net/rel/profile-page", type: "text/html"},
  ],
};
const response = (value: unknown) => new Response(JSON.stringify(value));

function resolver(upstream: () => Promise<Response> = async () => response(identity), limit = 1000) {
  const calls: {url: string; init?: RequestInit}[] = [];
  let now = 0;
  const resolve = createFediverseResolver({
    fetch: (async (url, init) => {
      calls.push({url: String(url), init});
      return upstream();
    }) as typeof fetch,
    now: () => now,
    maxCacheEntries: limit,
  });
  return {resolve, calls, advance: (ms: number) => { now += ms; }};
}

function examplePost(flag?: unknown): ContentProps {
  // Both live TargetQuery and legacy responses omitted the federation field.
  const parsed = buildContentFromResponse({data: {media: {
    code, user: {username, full_name: "李老师不是你老师", is_verified: true,
      ...(flag !== undefined ? {text_post_app_has_fediverse_enabled: flag} : {})},
    caption: {text: "禁止学习"}, text_post_app_info: {repost_count: 1},
  }}}, code, "123");
  assert.ok(parsed);
  return {...parsed, userAgent: "Discordbot/2.0"};
}

function componentText(content: ContentProps, type = "post") {
  const html = renderSeo({type, content});
  const json = html.match(/<script id="discord:component-embed" type="application\/json">(.*?)<\/script>/s)![1];
  return JSON.stringify(JSON.parse(json));
}

test("reported post with omitted federation flag gets its verified WebFinger badge", async () => {
  const r = resolver();
  const post = examplePost();
  assert.equal(post.isFederated, undefined);
  assert.ok(!componentText(post).includes(badge));
  const enriched = await enrichFediverseStatus(post, r.resolve);
  assert.equal(enriched.isFederated, true);
  assert.ok(componentText(enriched).includes(`<:verified:1557576231770128496> ${badge}`));
  assert.equal(post.isFederated, undefined, "do not mutate shared post-cache entries");
  assert.equal((await enrichFediverseStatus(post, r.resolve)).isFederated, true);
  assert.equal(r.calls.length, 1, "cached posts can reuse the shared identity cache");
  const request = r.calls[0];
  const url = new URL(request.url);
  assert.equal(url.origin, "https://www.threads.net");
  assert.equal(url.pathname, "/.well-known/webfinger");
  assert.equal(url.searchParams.get("resource"), identity.subject);
  assert.deepEqual([...new Headers(request.init?.headers).keys()], ["accept"]);
  assert.equal(request.init?.redirect, "error");
  assert.equal(request.init?.size, 32 * 1024);
});

test("explicit true/false flags remain authoritative; malformed flags remain unknown", async () => {
  let lookups = 0;
  for (const flag of [true, false]) {
    const post = examplePost(flag);
    assert.equal(post.isFederated, flag);
    const enriched = await enrichFediverseStatus(post, async () => { lookups++; return !flag; });
    assert.equal(enriched, post);
    assert.equal(componentText(enriched).includes(badge), flag);
  }
  assert.equal(lookups, 0);
  for (const flag of [null, "true", "false", 1, 0]) {
    const post = examplePost(flag);
    assert.equal(post.isFederated, undefined);
    assert.ok(!componentText(post).includes(badge));
    assert.equal((await enrichFediverseStatus(post, async () => true)).isFederated, true);
  }
});

test("profiles use the same identity fallback without changing their other fields", async () => {
  const r = resolver();
  const raw = {username, full_name: "李老师不是你老师", is_verified: true,
    text_post_app_has_fediverse_enabled: null, biography: "Public biography", follower_count: 100};
  const html = `<script type="application/json">${JSON.stringify({require: [
    ["RelayPrefetchedStreamCache", "next", [], ["adp_BarcelonaProfilePageDirectQueryRelayPreloader_test",
      {__bbox: {result: {data: {user: raw}}}}]],
  ]})}</script>`;
  const find = createUserFinder({
    fetch: (async () => new Response(html)) as typeof fetch,
    getCredential: async () => undefined,
    resolveFederation: r.resolve,
    totalBudgetMs: 1500,
  });
  const content = await find({username, userAgent: "Discordbot/2.0"});
  assert.ok(content);
  assert.equal(content.profile?.isFederated, true);
  assert.equal(content.description, raw.biography);
  assert.equal(content.profile?.followerCount, 100);
  assert.ok(componentText(content, "user").includes(badge));
  assert.equal(r.calls.length, 1);
});

test("lookups normalize names and deduplicate concurrent posts and profiles", async () => {
  const r = resolver();
  const results = await Promise.all(Array.from({length: 20}, (_, i) =>
    r.resolve(i % 2 ? `@${username.toUpperCase()}` : username)));
  assert.ok(results.every(value => value === true));
  assert.equal(r.calls.length, 1);
  r.advance(5 * 60 * 1000);
  assert.equal(await r.resolve(username), true);
  assert.equal(r.calls.length, 2);
});

test("only matching subjects with a Threads ActivityPub self link confirm federation", async () => {
  for (const value of [
    null, {}, {...identity, subject: "acct:someone_else@threads.net"},
    {...identity, subject: `acct:${username}@elsewhere.test`},
    {...identity, links: identity.links.slice(1)},
    ...["http://threads.net/ap/users/123/", "https://threads.net.attacker.test/ap/users/123/",
      "https://example.com/ap/users/123/", "https://user:pass@threads.net/ap/users/123/",
      "https://threads.net:444/ap/users/123/", "https://threads.net/@someone",
      "https://threads.net/ap/users/123/?other=user", "not a URL"].map(href =>
      ({...identity, links: [{...identity.links[0], href}]})),
    {...identity, links: [{...identity.links[0], rel: "alternate"}]},
    {...identity, links: [{...identity.links[0], type: "text/html"}]},
  ]) {
    const r = resolver(async () => response(value));
    assert.equal(await r.resolve(username), undefined);
    const post = await enrichFediverseStatus(examplePost(), r.resolve);
    assert.ok(!componentText(post).includes(badge));
  }
  assert.equal(await resolver(async () => response({...identity,
    subject: identity.subject.toUpperCase()})).resolve(username), true);
});

test("not-found identities are cached briefly; upstream failures stay unknown and retry sooner", async () => {
  for (const status of [404, 410]) {
    const r = resolver(async () => new Response("missing", {status}));
    assert.equal(await r.resolve(username), false);
    assert.equal(await r.resolve(username), false);
    assert.equal(r.calls.length, 1);
    r.advance(5 * 60 * 1000);
    await r.resolve(username);
    assert.equal(r.calls.length, 2);
  }
  for (const upstream of [
    async () => new Response("rate limited", {status: 429}),
    async () => new Response("unavailable", {status: 503}),
    async () => new Response("not JSON"),
    async () => { throw new Error("network unavailable"); },
  ]) {
    const r = resolver(upstream);
    assert.equal(await r.resolve(username), undefined);
    assert.equal(await r.resolve(username), undefined);
    assert.equal(r.calls.length, 1);
    r.advance(30 * 1000);
    await r.resolve(username);
    assert.equal(r.calls.length, 2);
  }
});

test("late lookups respect each caller's budget and warm later cached previews", async () => {
  let finish!: (value: Response) => void;
  const r = resolver(() => new Promise(resolve => { finish = resolve; }));
  const post = examplePost();
  const start = Date.now();
  assert.equal(await enrichFediverseStatus(post, r.resolve, 20), post);
  assert.ok(Date.now() - start < 500);
  assert.equal(await r.resolve(username, 0), undefined);
  const waiting = r.resolve(username);
  finish(response(identity));
  assert.equal(await waiting, true);
  assert.equal((await enrichFediverseStatus(post, r.resolve, 0)).isFederated, true);
  assert.equal(r.calls.length, 1);
});

test("lookup network timeout aborts the request and does not poison a post", async () => {
  let aborted = false;
  const resolve = createFediverseResolver({timeoutMs: 25, fetch: (async (_url, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        aborted = true;
        reject(new Error("aborted"));
      }, {once: true});
    })) as typeof fetch});
  const post = examplePost();
  assert.equal(await enrichFediverseStatus(post, resolve), post);
  assert.ok(aborted);
  assert.equal(await enrichFediverseStatus(post, async () => { throw new Error("failure"); }), post);
});

test("invalid usernames never reach the network and identity cache size is bounded", async () => {
  const r = resolver(async () => new Response("missing", {status: 404}), 2);
  for (const invalid of ["", "a/b", "a?resource=other", "a@elsewhere.test", "a\r\nInjected", "a".repeat(31)]) {
    assert.equal(await r.resolve(invalid), undefined);
  }
  assert.equal(r.calls.length, 0);
  for (const name of ["one", "two", "three", "two"]) await r.resolve(name);
  assert.equal(r.calls.length, 3);
  await r.resolve("one");
  assert.equal(r.calls.length, 4);
});

test("invalid cache limits and timeouts are rejected instead of creating unbounded work", () => {
  for (const invalid of [0, -1, NaN, Infinity, 1.5]) {
    assert.throws(() => createFediverseResolver({fetch, maxCacheEntries: invalid}), RangeError);
    assert.throws(() => createFediverseResolver({fetch, timeoutMs: invalid}), RangeError);
  }
});
