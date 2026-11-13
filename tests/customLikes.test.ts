/// <reference path="../src/types/application.d.ts" />
import assert from "node:assert/strict";
import {test} from "node:test";
import {componentJson} from "../src/utils/discordComponents";
import {buildContentFromResponse, getPostPageVariables, hasCustomLikeMetadata, normalizeThreadsPostResponse} from "../src/utils/fetch/findPost";
import {buildPostComponents} from "../src/utils/renderPostComponents";
import {avatarEmojiSource, postEmojis, readCustomLike, readInlineEmoji} from "../src/utils/threadsEmojis";

const code = "DfopiLuEaje";
const gif = "https://media0.giphy.com/media/TKa7fQzChHylCQ89to/200.gif";
const rawLike = {type: "STICKER", emoji: null, sticker_type: "GIF", sticker_url: gif};
function response(customLike: unknown = rawLike) {
  return {data: {media: {code, id: "4028652535636142302_24919373880", caption: {text: "按讚有67。"},
    user: {username: "ikun_0721_", full_name: "ikun", profile_pic_url: "https://scontent.cdninstagram.com/avatar.jpg"},
    like_count: 13, image_versions2: {candidates: []},
    text_post_app_info: {custom_like: customLike, repost_count: 1, direct_reply_count: 1}}}};
}
function content(value: unknown = rawLike): ContentProps {
  const post = buildContentFromResponse(response(value), code, "4028652535636142302");
  assert.ok(post);
  return {...post, userAgent: "Discordbot/2.0"};
}

test("the live TargetQuery shape extracts the 67 custom like and preserves the legacy parser", () => {
  const raw = response();
  const normalized = normalizeThreadsPostResponse(raw);
  assert.equal(normalized.data.data.edges[0].node.thread_items[0].post, raw.data.media);
  assert.equal((raw.data as any).data, undefined, "normalization must not mutate upstream data");
  assert.equal(normalizeThreadsPostResponse(normalized).data.data.edges.length, 1);
  assert.equal(normalizeThreadsPostResponse({data: {media: null}}).data.media, null);
  assert.equal(content().customLike?.sticker?.url, gif);
  assert.equal(content().likeCount, 13);
  assert.equal(hasCustomLikeMetadata(raw, code), true);
  assert.equal(hasCustomLikeMetadata(response(null), code), true);
  assert.equal(hasCustomLikeMetadata(response(), "anotherPost"), false);
  assert.equal(hasCustomLikeMetadata({data: {media: {code, user: {}, text_post_app_info: {}}}}, code), false);
  const variables = JSON.parse(getPostPageVariables("4028652535636142302", true));
  assert.equal(variables.__relay_internal__pv__BarcelonaHasCustomLikesConsumptionrelayprovider, true);
  assert.equal(variables.__relay_internal__pv__BarcelonaIsLoggedInrelayprovider, true);
  assert.equal(JSON.parse(getPostPageVariables("123")).__relay_internal__pv__BarcelonaIsLoggedInrelayprovider, false);
});

test("custom likes reuse stable GIPHY keys across tracking URLs and inline stickers", () => {
  const sticker = content().customLike!.sticker!;
  const rotated = readCustomLike({...rawLike,
    sticker_url: "https://media2.giphy.com/media/v1.rotated/TKa7fQzChHylCQ89to/200.gif?tracking=1"});
  assert.equal(rotated?.sticker?.key, sticker.key);
  assert.equal(readInlineEmoji({inline_sticker_fragment: {
    sticker_url: gif, sticker_id: "TKa7fQzChHylCQ89to",
  }})?.key, sticker.key);
  for (const value of [null, {}, {type: "OTHER", sticker_url: gif},
    {...rawLike, sticker_url: "https://evil.example/emoji.gif"},
    {...rawLike, sticker_url: "http://media0.giphy.com/emoji.gif"}]) {
    assert.equal(readCustomLike(value), undefined);
  }
});

test("emoji sources are ordered avatar, custom like, body, attachment, quote", () => {
  const post = content();
  const inline = (key: string): InlineEmojiProps => ({key, url: gif, offset: 0, length: 1});
  post.emojis = [inline("body")];
  post.textAttachmentEmojis = [inline("attachment")];
  post.quotedPost = {quoted: true, username: "quote", caption: "", emojis: [inline("quote")]};
  assert.deepEqual(postEmojis(post).map(source => source.key), [
    avatarEmojiSource(post.authorIcon)!.key, post.customLike!.sticker!.key, "body", "attachment", "quote",
  ]);
});

test("CV2 replaces the like count icon with the cached animated sticker, with a heart fallback", () => {
  const post = content();
  const source = post.customLike!.sticker!;
  post.discordEmojis = {[source.key]: {id: "1800000000000000001", name: `ft_${source.key}`, animated: true}};
  const text = JSON.stringify(buildPostComponents(post));
  assert.ok(text.includes(`<a:ft_${source.key}:1800000000000000001> 13`));
  assert.ok(Buffer.byteLength(componentJson(buildPostComponents(post))) <= 3000);
  const fallback = JSON.stringify(buildPostComponents({...post, discordEmojis: {}}));
  assert.ok(fallback.includes("❤️ 13"));
  assert.ok(!fallback.includes("<a:ft_"));
  post.discordEmojis[source.key].id = "not-a-discord-id";
  assert.ok(JSON.stringify(buildPostComponents(post)).includes("❤️ 13"));
});

test("Unicode custom likes render without upload and unsafe markup stays escaped", () => {
  const post = content({type: "EMOJI", emoji: "🔥"});
  assert.equal(post.customLike?.emoji, "🔥");
  assert.equal(postEmojis({...post, authorIcon: undefined}).length, 0);
  assert.ok(JSON.stringify(buildPostComponents(post)).includes("🔥 13"));
  const unsafe = content({type: "EMOJI", emoji: "<a:fake:123>"});
  assert.ok(!componentJson(buildPostComponents(unsafe)).includes('"<a:fake:123>'));
  assert.equal(readCustomLike({type: "EMOJI", emoji: " ".repeat(100)}), undefined);
});
