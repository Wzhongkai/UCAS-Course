import { resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const sources = [
  { topic: "chatgpt", handle: "ChatGPT" },
  { topic: "chatgpt", handle: "OpenAI" },
  { topic: "chatgpt", handle: "OpenAIDevs" },
  { topic: "chatgpt", handle: "thsottiaux" },
  { topic: "chatgpt", handle: "gdb" },
  { topic: "antigravity", handle: "antigravity" },
  { topic: "antigravity", handle: "_mohansolo" },
  { topic: "claude", handle: "claudeai" },
  { topic: "claude", handle: "ClaudeDevs" },
  { topic: "claude", handle: "AnthropicAI" },
  { topic: "claude", handle: "bcherny" }
];
const usage = "用法：node scripts/fetch-x-news.mjs [--topic chatgpt|antigravity|claude] [--quota] [--limit 每个账号的条数]";
const quotaPatterns = [
  /\bquotas?\b/iu,
  /\b(?:usage|rate|message|token|weekly)\s+limits?\b/iu,
  /\b(?:5|five)[-\s]hour\s+(?:allowances?|windows?|limits?|resets?)\b/iu,
  /\b(?:weekly|global|banked|usage|limit)\s+(?:resets?|refresh(?:es)?)\b/iu,
  /\b(?:reset(?:ting)?|refresh(?:ing)?)(?:\s+[\w-]+){0,4}\s+(?:limits?|usage|credits)\b/iu,
  /\busage\s+credits?\b/iu
];

export const isQuotaNews = (text) => quotaPatterns.some((pattern) => pattern.test(text));

export function parseXProfile(html, handle) {
  const posts = new Map();
  let foundTimeline = false;
  let foundPostEntry = false;

  // X embeds the public timeline as JSON encoded inside a string literal.
  // Read and decode the string as data without running any page scripts.
  for (const [, script] of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/giu)) {
    for (const [, encoded] of script.matchAll(/\bvalue:("\{\\"data\\":\{\\"user_result_by_screen_name\\"(?:[^"\\]|\\[\s\S])*")/gu)) {
      let payload;
      try {
        payload = JSON.parse(JSON.parse(encoded));
      } catch {
        continue;
      }
      const instructions = payload?.data?.user_result_by_screen_name?.result
        ?.profile_user_originals_timeline?.timeline?.instructions;
      if (!Array.isArray(instructions)) continue;
      foundTimeline = true;

      for (const instruction of instructions) {
        // Pinned posts can be older than every post on the timeline.
        if (instruction?.__typename !== "TimelineAddEntries" || !Array.isArray(instruction.entries)) continue;
        for (const entry of instruction.entries) {
          const id = /^tweet-(\d+)$/u.exec(entry?.entry_id ?? "")?.[1];
          if (!id) continue;
          foundPostEntry = true;
          const result = entry.content?.content?.tweet_results?.result;
          const post = result?.tweet ?? result;
          const author = post?.core?.user_results?.result;
          const screenName = author?.core?.screen_name ?? author?.legacy?.screen_name;
          if (post?.rest_id !== id || typeof screenName !== "string" || screenName.toLowerCase() !== handle.toLowerCase()) continue;

          const text = post.note_tweet?.note_tweet_results?.result?.text ?? post.details?.full_text ?? post.legacy?.full_text;
          const time = new Date(post.details?.created_at_ms ?? post.legacy?.created_at_ms ?? post.legacy?.created_at);
          if (typeof text !== "string" || !text.trim() || !Number.isFinite(time.getTime())) continue;
          posts.set(id, {
            id,
            text: text.trim(),
            publishedAt: time.toISOString(),
            url: `https://x.com/${handle}/status/${id}`
          });
        }
      }
    }
  }

  if (!foundTimeline || (foundPostEntry && posts.size === 0)) {
    throw new Error("X 主页未返回可解析的公开时间线");
  }
  return [...posts.values()].sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
}

export async function fetchXNews({ topic, quotaOnly = false, limit = 2, fetchImpl = fetch } = {}) {
  const selected = sources.filter((source) => !topic || source.topic === topic);
  const results = await Promise.allSettled(selected.map(async ({ handle }) => {
    const url = `https://x.com/${handle}`;
    const options = {
      redirect: "error",
      signal: AbortSignal.timeout(12_000)
    };
    let response = await fetchImpl(url, options);
    if ([502, 503, 504].includes(response.status)) {
      await response.body?.cancel();
      await wait(600, undefined, { signal: options.signal });
      response = await fetchImpl(url, options);
    }
    if (!response.ok) throw new Error(`X 主页请求失败（HTTP ${response.status}）`);
    const html = await response.text();
    const posts = parseXProfile(html, handle);
    const matching = quotaOnly ? posts.filter(({ text }) => isQuotaNews(text)) : posts;
    return matching.slice(0, limit);
  }));
  return selected.map((source, index) => {
    const result = results[index];
    if (result.status === "fulfilled") return { ...source, posts: result.value };
    const reason = result.reason;
    const error = ["TimeoutError", "AbortError"].includes(reason?.name) ? "X 主页请求超时"
      : reason instanceof TypeError ? "连接 X 主页失败" : reason.message;
    return { ...source, posts: [], error };
  });
}

async function main() {
  let values;
  try {
    ({ values } = parseArgs({ options: {
      topic: { type: "string" },
      quota: { type: "boolean" },
      limit: { type: "string", default: "2" },
      help: { type: "boolean", short: "h" }
    } }));
    if (values.topic !== undefined && !sources.some((source) => source.topic === values.topic)) {
      throw new Error("主题须为 chatgpt、antigravity 或 claude");
    }
    if (!/^\d+$/u.test(values.limit) || !Number.isSafeInteger(Number(values.limit)) || Number(values.limit) < 1) {
      throw new Error("--limit 须为正整数");
    }
  } catch (error) {
    console.error(error.message);
    console.error(usage);
    process.exitCode = 1;
    return;
  }

  if (values.help) {
    console.log(usage);
    return;
  }
  const news = await fetchXNews({ topic: values.topic, quotaOnly: values.quota, limit: Number(values.limit) });
  console.log(JSON.stringify(news, null, 2));
  if (news.some((source) => source.error)) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
