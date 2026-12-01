import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { formatPost, parseFeed, runPush } from "../scripts/push-x-news.mjs";
import { createCommandHandler } from "../src/qq/commands.mjs";
import { createQqStore, shanghaiDayStart, X_NEWS_NOTIFICATION } from "../src/qq/store.mjs";

const source = { topic: "chatgpt", handle: "thsottiaux" };
const item = (id, time, body) => `<item><title>Post</title><link>https://x.com/thsottiaux/status/${id}</link><pubDate>${new Date(time).toUTCString()}</pubDate><description><![CDATA[${body}]]></description></item>`;
const feed = (...items) => `<rss><channel><title>Tibo (@thsottiaux)</title>${items.join("")}</channel></rss>`;

test("资讯译文保留换行、空行和配图位置，标注北京时间与出处", async () => {
  const [post] = parseFeed(feed(item(1, "2026-12-01T06:13:50Z",
    '<p>Global reset tomorrow around 4pm PST.<br>First line.<br><br></p><p>Next paragraph.</p><p><img src="https://pbs.twimg.com/media/sample.jpg?name=orig" />https://pbs.twimg.com/media/sample.jpg?name=orig</p>')), source);
  const translations = ["全局额度将重置。", "第一行。", "下一段。"];
  const content = await formatPost(post, async () => Response.json({
    responseStatus: 200, responseData: { translatedText: translations.shift() }
  }));
  assert.equal(content, [
    "Tibo\n@thsottiaux", "全局额度将重置。\n第一行。\n\n下一段。",
    "[图片]",
    "预告重置时间 2026-12-02 08:00 左右（北京时间）\n2026-12-01 14:13（北京时间） · X\n原帖  https://x.com/thsottiaux/status/1"
  ].join("\n\n"));
});

test("每帖一条、按收件人补发当天帖子，取消订阅清除待发消息", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qq-x-news-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const open = () => createQqStore({ directory, appId: "x-test", adminOpenids: ["not-subscribed"] });
  const store = open();
  const command = createCommandHandler({ store, xNewsEnabled: true });
  const message = (userId, content) => command({ userId, content });
  assert.match(await message("sub-a", "目录"), /订阅AI资讯 额度 \/ 订阅AI资讯 全部/);
  assert.match(await message("sub-a", "AI资讯订阅状态"), /未订阅/);
  assert.match(await message("sub-a", "订阅 AI 资讯"), /已开启/);
  assert.match(await message("sub-b", "订阅AI资讯"), /已开启/);
  const now = Date.now();
  const dayStart = shanghaiDayStart(now);
  const xml = feed(item(1, dayStart - 1000, "昨天旧帖"), item(2, dayStart, "新闻一"), item(3, dayStart + 1000, "新闻二"));
  const run = (instance) => runPush({ store: instance, selected: [source], now: Math.max(now, dayStart + 1000), fetchImpl: async () => new Response(xml) });
  assert.match(await run(open()), /入队 4 条/);
  assert.match(await run(open()), /入队 0 条/);
  assert.match(await message("sub-c", "订阅AI资讯"), /已开启/);
  assert.match(await run(open()), /入队 2 条/);
  assert.match(await message("sub-b", "取消订阅AI资讯"), /已关闭/);
  const sent = [];
  await store.drainNotifications({ accountExists: () => false, send: (userId, text, delivery) => {
    assert.equal(delivery.kind, X_NEWS_NOTIFICATION);
    sent.push({ userId, text });
  } });
  assert.deepEqual(sent.map(({ userId }) => userId), ["sub-a", "sub-a", "sub-c", "sub-c"]);
  assert.match(sent[0].text, /新闻一/);
  assert.match(sent[1].text, /新闻二/);
  assert.doesNotMatch(sent[0].text, /旧帖|新闻二/);
  assert.match(await message("sub-a", "取消订阅AI资讯"), /已关闭/);
  assert.match(await message("sub-a", "订阅AI资讯"), /已开启/);
  assert.match(await run(open()), /入队 0 条/);
  assert.match(await message("sub-b", "订阅AI资讯"), /已开启/);
  assert.match(await run(open()), /入队 2 条/);
});

test("北京时间日界线是 UTC 的 16:00", () => {
  assert.equal(shanghaiDayStart(Date.parse("2026-12-01T15:59:59Z")), Date.parse("2026-11-30T16:00:00Z"));
  assert.equal(shanghaiDayStart(Date.parse("2026-12-01T16:00:00Z")), Date.parse("2026-12-01T16:00:00Z"));
});

test("额度与全部模式独立，切换后移除不匹配的待发项，已发帖子不会重复补发", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qq-x-news-mode-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = createQqStore({ directory, appId: "x-test" });
  const command = createCommandHandler({ store, xNewsEnabled: true });
  const message = (userId, content) => command({ userId, content });
  assert.match(await message("all", "订阅AI资讯 全部"), /全部资讯/);
  assert.match(await message("quota", "订阅AI资讯 额度"), /仅额度/);
  assert.match(await message("quota", "AI资讯订阅状态"), /仅额度/);

  const now = Date.now();
  const xml = feed(item(1, now, "产品更新"), item(2, now, "Global reset today"));
  const run = () => runPush({ store, selected: [source], now, fetchImpl: async (url) =>
    new URL(url).hostname === "fxtwitter.com" ? new Response(xml) : Response.json({
      responseStatus: 200, responseData: { translatedText: "今日全局额度重置" }
    }) });
  assert.match(await run(), /入队 3 条/);
  await message("all", "订阅AI资讯 额度");
  const sent = [];
  const drain = () => store.drainNotifications({ send: (userId, text) => sent.push({ userId, text }) });
  await drain();
  assert.deepEqual(sent.map(({ userId }) => userId).sort(), ["all", "quota"]);
  assert.ok(sent.every(({ text }) => text.includes("今日全局额度重置")));

  await message("quota", "订阅AI资讯 全部");
  assert.match(await run(), /入队 1 条/);
  await drain();
  assert.equal(sent.length, 3);
  assert.equal(sent[2].userId, "quota");
  assert.match(sent[2].text, /产品更新/);
});
