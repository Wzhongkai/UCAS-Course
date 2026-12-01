import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { createQqStore } from "../src/qq/store.mjs";
import { formatShanghaiTime } from "../src/qq/format.mjs";
import { isQuotaNews, sources } from "./fetch-x-news.mjs";

const HOUR = 3_600_000;
const LOOKBACK = 26 * HOUR;
const MAX_PER_CHECK = 8;

function decodeEntities(text) {
  const entities = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return text.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/giu, (entity, key) => {
    if (key[0] !== "#") return entities[key.toLowerCase()];
    const code = key[1].toLowerCase() === "x" ? parseInt(key.slice(2), 16) : Number(key.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });
}

export function parseFeed(xml, source) {
  if (!/<rss\b[\s\S]*<\/rss>\s*$/iu.test(xml)) throw new Error("RSS 响应不完整");
  const channelTitle = decodeEntities(xml.match(/<channel>\s*<title>([^<]*)<\/title>/iu)?.[1] ?? "");
  const author = channelTitle.replace(/\s*\(@[\w]+\)\s*$/u, "").replace(/\s+/gu, " ").trim().slice(0, 100);
  const posts = new Map();
  for (const [, item] of xml.matchAll(/<item>([\s\S]*?)<\/item>/giu)) {
    const link = item.match(/<link>([^<]+)<\/link>/iu)?.[1];
    const match = /^https:\/\/(?:x\.com|twitter\.com)\/([\w]+)\/status\/(\d+)$/iu.exec(link ?? "");
    if (!match || match[1].toLowerCase() !== source.handle.toLowerCase()) continue;
    const time = Date.parse(item.match(/<pubDate>([^<]+)<\/pubDate>/iu)?.[1]);
    if (!Number.isFinite(time)) continue;
    const html = item.match(/<description><!\[CDATA\[([\s\S]*?)\]\]><\/description>/iu)?.[1] ?? "";
    const body = html.replace(/<blockquote\b[^>]*>[\s\S]*?<\/blockquote>/giu, "");
    const text = decodeEntities(body.replace(/<\/p>\s*<p(?:\s[^>]*)?>/giu, "\n\n")
      .replace(/<br\s*\/?\s*>/giu, "\n").replace(/<[^>]*>/gu, "")).trim()
      || decodeEntities(item.match(/<title>([^<]*)<\/title>/iu)?.[1] ?? "").trim();
    const images = [...new Set([...body.matchAll(/<img\b[^>]*\bsrc="(https:\/\/pbs\.twimg\.com\/media\/[\w.-]{1,100})(?:\?[^"\s]*)?"/giu)]
      .map(([, url]) => url))].slice(0, 4);
    if (!text && !images.length) continue;
    const id = match[2];
    posts.set(id, { ...source, author, id, time, text, images, url: `https://x.com/${source.handle}/status/${id}` });
  }
  return [...posts.values()].sort((a, b) => b.time - a.time);
}

async function getSource(source, fetchImpl) {
  const handle = source.handle === "antigravity" ? "Antigravity" : source.handle.toLowerCase();
  const spellings = [...new Set([handle, source.handle, handle[0].toUpperCase() + handle.slice(1)])];
  let failure;
  for (const candidate of spellings) {
    try {
      const response = await fetchImpl(`https://fxtwitter.com/${candidate}/feed.xml`, {
        redirect: "error", signal: AbortSignal.timeout(12_000)
      });
      if (response.status === 429) throw new Error("RSS 请求限流（HTTP 429）");
      if (!response.ok) {
        await response.body?.cancel();
        failure = new Error(`RSS 请求失败（HTTP ${response.status}）`);
        continue;
      }
      const posts = parseFeed(await response.text(), source);
      if (posts.length) return posts;
      failure = new Error("RSS 无可用帖子");
    } catch (error) {
      if (error.message.includes("HTTP 429")) throw error;
      failure = error;
    }
  }
  throw failure;
}

async function translateLine(line, fetchImpl, signal) {
  const chars = Array.from(line);
  let end = 0;
  let bytes = 0;
  // MyMemory accepts at most 500 UTF-8 bytes. Preserve any overflow in the original language.
  while (end < chars.length && bytes + Buffer.byteLength(chars[end]) <= 480) {
    bytes += Buffer.byteLength(chars[end++]);
  }
  if (end < chars.length) {
    const boundary = chars.slice(0, end).join("").lastIndexOf(" ");
    if (boundary > 0) end = Array.from(chars.slice(0, end).join("").slice(0, boundary)).length;
  }
  const excerpt = chars.slice(0, end).join("");
  const url = new URL("https://api.mymemory.translated.net/get");
  url.search = new URLSearchParams({ q: excerpt, langpair: "en|zh-CN" });
  const response = await fetchImpl(url, { redirect: "error", signal });
  if (!response.ok) throw new Error(`翻译接口 HTTP ${response.status}`);
  const result = await response.json();
  const chinese = result?.responseData?.translatedText;
  if (Number(result?.responseStatus) !== 200 || typeof chinese !== "string" || !/\p{Script=Han}/u.test(chinese)) {
    throw new Error("翻译服务未返回中文译文");
  }
  return {
    text: decodeEntities(chinese).replace(/[\r\n]+/gu, " ").trim() + chars.slice(end).join(""),
    partial: end < chars.length
  };
}

function resetTiming(post) {
  if (post.handle !== "thsottiaux" || !/global reset tomorrow around 4\s*pm\s+pst\b/iu.test(post.text)) return "";
  const pst = new Date(post.time - 8 * HOUR);
  const timestamp = Date.UTC(pst.getUTCFullYear(), pst.getUTCMonth(), pst.getUTCDate() + 1, 24);
  return `预告重置时间 ${formatShanghaiTime(timestamp)} 左右（北京时间）`;
}

export async function formatPost(post, fetchImpl = fetch) {
  const lineSignal = AbortSignal.timeout(10_000);
  let partial = false;
  let toTranslate = 8;
  const text = post.images.length ? post.text.replace(/https:\/\/pbs\.twimg\.com\/media\/[^\s<>]+/giu, "") : post.text;
  const excerpt = text.length > 1350 ? `${text.slice(0, 1350)}…` : text;
  const lines = await Promise.all(excerpt.split(/\r\n?|\n/u).map(async (line) => {
    if (!/[A-Za-z]{2}/u.test(line) || /^\s*https?:\/\/\S+\s*$/iu.test(line)) return line;
    if (toTranslate-- <= 0) { partial = true; return line; }
    try {
      const translated = await translateLine(line, fetchImpl, lineSignal);
      if (translated.partial) partial = true;
      return translated.text;
    }
    catch { partial = true; return line; }
  }));
  const body = lines.map((line) => line.trimEnd()).join("\n").replace(/\n{3,}/gu, "\n\n").trim();
  const author = [post.author, `@${post.handle}`].filter(Boolean).join("\n");
  const media = post.images.length ? (post.images.length === 1 ? "[图片]" : `[图片 × ${post.images.length}]`) : "";
  const footer = [resetTiming(post), partial ? "部分正文保留原文" : "", `${formatShanghaiTime(post.time)}（北京时间） · X`, `原帖  ${post.url}`]
    .filter(Boolean).join("\n");
  const bodyLimit = 1850 - author.length - media.length - footer.length - 6;
  const displayed = body.length > bodyLimit ? `${body.slice(0, bodyLimit - 1).trimEnd()}…` : body;
  return [author, displayed, media, footer].filter(Boolean).join("\n\n")
    .replace(/[<>]/gu, (character) => character === "<" ? "＜" : "＞");
}

export async function runPush({ store, quotaOnly = false, selected = sources, fetchImpl = fetch, now = Date.now(), preview = console.log }) {
  if (store && !await store.hasXNewsSubscription()) return "当前无人订阅，跳过抓取";
  const candidates = [];
  let available = 0;
  for (let offset = 0; offset < selected.length; offset += 4) {
    const batch = selected.slice(offset, offset + 4);
    const responses = await Promise.allSettled(batch.map((source) => getSource(source, fetchImpl)));
    responses.forEach((result, index) => {
      if (result.status === "fulfilled") { available++; candidates.push(...result.value); }
      else console.error(`@${batch[index].handle} ${result.reason.message}`);
    });
  }
  if (!available) throw new Error("所有 RSS 来源均未取到内容");
  const posts = candidates.filter((post) => post.time > now - LOOKBACK && post.time <= now)
    .map((post) => ({ ...post, quota: isQuotaNews(post.text) }))
    .filter((post) => !quotaOnly || post.quota);
  posts.sort((a, b) => store ? a.time - b.time : b.time - a.time);
  const chosen = store ? (await store.wantedXNewsPosts(posts, now)).slice(0, MAX_PER_CHECK) : posts.slice(0, 1);
  let count = 0;
  for (const post of chosen) {
    const content = await formatPost(post, fetchImpl);
    if (store) count += await store.enqueueXNews({ id: post.id, time: post.time, quota: post.quota, content });
    else { preview(content); count++; }
  }
  return `读取 ${available}/${selected.length} 个来源，${store ? "入队" : "预览"} ${count} 条 QQ 消息`;
}

async function main() {
  const { values } = parseArgs({ options: {
    enqueue: { type: "boolean" }, quota: { type: "boolean" }, account: { type: "string" }
  } });
  const selected = values.account ? sources.filter(({ handle }) => handle.toLowerCase() === values.account.toLowerCase()) : sources;
  if (!selected.length) throw new Error("账号未在资讯来源列表中");
  if (values.enqueue && (process.env.QQ_X_NEWS_ENABLED !== "1" || process.env.QQ_BOT_ENABLED !== "1" || !process.env.QQ_BOT_APP_ID)) {
    throw new Error("请先启用 QQ 机器人和 AI 资讯订阅");
  }
  const store = values.enqueue ? createQqStore() : undefined;
  console.error(await runPush({ store, quotaOnly: values.quota, selected }));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
