/**
 * workbuddy-claude-proxy
 *
 * 把本机已登录的 WorkBuddy（国内版）账号接入 Claude Code / CC GUI：
 *
 *   Claude Code (IDEA CC GUI 插件)
 *     -> ANTHROPIC_BASE_URL=http://127.0.0.1:<port>
 *     -> 本代理：Anthropic /v1/messages  <->  OpenAI /v1/chat/completions 双向翻译
 *     -> 复用 dsh-connect-workbuddy 插件的传输层（凭据/设备身份/渠道校验处理）
 *     -> https://copilot.tencent.com/v2/chat/completions
 *
 * 凭据来源（按优先级自动发现，全部只读）：
 *   1. $DSH_HOME/workbuddy-vault/cn/*.json（DSH 插件自己的凭据库，有就用）
 *   2. WorkBuddy 桌面端登录文件 %LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\
 *      —— 同事没装 DSH 插件也能用，只要装了 WorkBuddy 桌面端并登录即可
 * token 过期前自动用上游 refresh 端点续期；桌面端文件永不写入。
 *
 * 运行要求：Node >= 22（插件 bundle 的要求），无需任何 npm 依赖。
 *
 * 环境变量：
 *   WBWB_PORT          监听端口（默认 8787，只绑 127.0.0.1）
 *   WBWB_API_KEY       可选；设置后请求必须带匹配的 x-api-key / Authorization Bearer
 *   WBWB_MAIN_MODEL    claude-sonnet/opus 等主模型映射（默认 deepseek-v4-pro）
 *   WBWB_SMALL_MODEL   claude-haiku 等轻量模型映射（默认 deepseek-v4-flash）
 *   WBWB_ACCOUNT_ID    可选；指定 vault 里某个 accountId，否则用默认账号
 *   DSH_HOME           DSH 主目录（默认 ~/.dsh）
 *
 * 免责声明：走的是 WorkBuddy 客户端自身的非官方接口，上游收紧时可能失效；
 * 每次调用消耗你自己账号的积分。
 */

import http from "node:http";
import { randomUUID } from "node:crypto";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// 插件 bundle（复用其传输层与凭据层，不重新实现协议细节）
// ---------------------------------------------------------------------------
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
// bundle 解析顺序：本目录 vendor/（分发形态，随文件夹携带）-> DSH 插件安装位置（开发形态）
const BUNDLE_FILENAME = "host-heartbeat-WSrMdV6b.js";
const VENDOR_BUNDLE = path.join(path.dirname(fileURLToPath(import.meta.url)), "vendor", BUNDLE_FILENAME);
const PLUGIN_BUNDLE = path.join(
  DSH_HOME,
  "profiles",
  "desktop",
  "node_modules",
  "dsh-connect-workbuddy",
  "lib",
  BUNDLE_FILENAME
);

let bundle;
let bundleSource = "";
for (const candidate of [VENDOR_BUNDLE, PLUGIN_BUNDLE]) {
  try {
    bundle = await import(new URL(`file:///${candidate.replace(/\\/g, "/")}`).href);
    bundleSource = candidate;
    break;
  } catch { /* 尝试下一个 */ }
}
if (!bundle) {
  console.error(`[wb-proxy] 无法加载传输层 bundle（vendor 与插件位置均失败）：`);
  console.error(`[wb-proxy]   1. ${VENDOR_BUNDLE}`);
  console.error(`[wb-proxy]   2. ${PLUGIN_BUNDLE}`);
  console.error(String(bundle));
  process.exit(1);
}

const {
  nt: WorkBuddyUpstreamClient,
  F: WorkBuddyCredentialStore,
  yt: prepareChatBody,
  vt: perturbChannelFingerprints,
  st: forceNeutralHead,
  rt: channelGateMemberOf,
  w: FALLBACK_WORKBUDDY_MODELS,
} = bundle;

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------
const PORT = Number(process.env.WBWB_PORT || 8787);
const API_KEY = process.env.WBWB_API_KEY || "";
const MAIN_MODEL = process.env.WBWB_MAIN_MODEL || "deepseek-v4-pro";   // claude-sonnet/opus 映射目标
const SMALL_MODEL = process.env.WBWB_SMALL_MODEL || "deepseek-v4-flash"; // claude-haiku 映射目标
const DEFAULT_EFFORT = process.env.WBWB_DEFAULT_EFFORT || "low"; // 11150 时自动补的档位
const ACCOUNT_ID = process.env.WBWB_ACCOUNT_ID || "";

const client = new WorkBuddyUpstreamClient((message) => {
  console.warn(`[wb-proxy] ${message}`);
}, {}, {});
const store = new WorkBuddyCredentialStore({ region: "cn", refresh: (c) => client.refreshToken(c) });
if (ACCOUNT_ID) store.selectAccount(ACCOUNT_ID);

const log = (...a) => console.log(`[${new Date().toISOString()}]`, ...a);

// ---------------------------------------------------------------------------
// 模型映射
// ---------------------------------------------------------------------------
function mapModel(model) {
  const m = String(model || "");
  if (/(^|[-_])haiku([-_]|$)/i.test(m)) return SMALL_MODEL;
  if (/^claude/i.test(m)) return MAIN_MODEL;
  return m; // 已是 workbuddy 模型 id（glm-5.3 / kimi-k3-1 / ...）则透传
}

// ---------------------------------------------------------------------------
// Anthropic -> OpenAI 请求翻译
// ---------------------------------------------------------------------------
function textOfContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

function systemMessageOf(body) {
  const s = body.system;
  if (!s) return null;
  const text = typeof s === "string" ? s : textOfContent(s);
  return text ? { role: "system", content: text } : null;
}

function translateMessages(messages) {
  const out = [];
  for (const msg of messages || []) {
    const role = msg.role;
    const content = msg.content;

    if (typeof content === "string") {
      out.push({ role, content });
      continue;
    }
    if (!Array.isArray(content)) continue;

    if (role === "assistant") {
      // text 块合并，tool_use 块变成 tool_calls
      const textParts = [];
      const toolCalls = [];
      for (const b of content) {
        if (b?.type === "text") textParts.push(b.text);
        else if (b?.type === "tool_use")
          toolCalls.push({
            id: b.id || `call_${randomUUID().slice(0, 8)}`,
            type: "function",
            function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
          });
        // thinking 块丢弃（上游自己出推理）
      }
      const m = { role: "assistant", content: textParts.join("\n") || null };
      if (toolCalls.length) m.tool_calls = toolCalls;
      out.push(m);
      continue;
    }

    // user：可能混有 tool_result 与文本/图片
    const toolResults = content.filter((b) => b?.type === "tool_result");
    const rest = content.filter((b) => b?.type !== "tool_result");
    for (const tr of toolResults) {
      out.push({
        role: "tool",
        tool_call_id: tr.tool_use_id || tr.tool_call_id || "",
        content: typeof tr.content === "string" ? tr.content : textOfContent(tr.content) || "",
      });
    }
    if (rest.length) {
      const parts = [];
      for (const b of rest) {
        if (b?.type === "text" && b.text) parts.push({ type: "text", text: b.text });
        else if (b?.type === "image" && b.source) {
          const src = b.source;
          let url = "";
          if (src.type === "base64") url = `data:${src.media_type};base64,${src.data}`;
          else if (src.type === "url") url = src.url;
          if (url) parts.push({ type: "image_url", image_url: { url } });
        }
      }
      if (parts.length)
        out.push({ role: "user", content: parts.every((p) => p.type === "text") ? parts.map((p) => p.text).join("\n") : parts });
    }
  }
  return out;
}

function translateTools(tools) {
  if (!Array.isArray(tools) || !tools.length) return undefined;
  return tools.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      ...(t.description ? { description: t.description } : {}),
      parameters: t.input_schema || { type: "object", properties: {} },
    },
  }));
}

function translateToolChoice(tc) {
  if (!tc) return undefined;
  if (tc.type === "auto") return "auto";
  if (tc.type === "any") return "required";
  if (tc.type === "tool") return { type: "function", function: { name: tc.name } };
  return undefined;
}

function anthropicToOpenAI(anthropicBody) {
  const obj = {
    model: mapModel(anthropicBody.model),
    messages: [],
    stream: true,
  };
  const sys = systemMessageOf(anthropicBody);
  if (sys) obj.messages.push(sys);
  obj.messages.push(...translateMessages(anthropicBody.messages));
  const tools = translateTools(anthropicBody.tools);
  if (tools) {
    obj.tools = tools;
    const tc = translateToolChoice(anthropicBody.tool_choice);
    if (tc) obj.tool_choice = tc;
  }
  if (typeof anthropicBody.max_tokens === "number" && anthropicBody.max_tokens > 0) obj.max_tokens = anthropicBody.max_tokens;
  if (typeof anthropicBody.temperature === "number") obj.temperature = anthropicBody.temperature;
  if (typeof anthropicBody.top_p === "number") obj.top_p = anthropicBody.top_p;
  if (anthropicBody.stop_sequences?.length) obj.stop = anthropicBody.stop_sequences;
  // Anthropic thinking 参数 -> 上游 reasoning_effort
  // （部分模型如 glm-5.1 缺省档位会被 11150 拒绝，运行时还有重试兜底）
  if (anthropicBody.thinking?.type === "enabled") {
    const budget = anthropicBody.thinking.budget_tokens ?? 0;
    obj.reasoning_effort = budget >= 32768 ? "high" : "low";
  }
  // stream_usage：让上游在收尾帧带回 usage
  obj.stream_options = { include_usage: true };
  return obj;
}

/** 上游 400 且 body 提到 reasoning effort 不被支持时返回 true。 */
function isReasoningEffortRejection(message) {
  return typeof message === "string" && message.includes("11150") && message.includes("reasoning effort");
}

// ---------------------------------------------------------------------------
// OpenAI SSE -> Anthropic SSE 翻译
// ---------------------------------------------------------------------------
const STOP_REASON = { stop: "end_turn", length: "max_tokens", tool_calls: "tool_use", tool_use: "tool_use" };

class AnthropicStream {
  constructor(res, model) {
    this.res = res;
    this.model = model;
    this.inputTokens = 0;
    this.outputTokens = 0;
    this.nextIndex = 0;
    this.textBlock = -1;
    this.thinkBlock = -1;
    this.toolBlocks = new Map(); // upstream tool index -> anthropic block index
    this.stopReason = "end_turn";
    this.started = false;
  }

  write(event) {
    this.res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  }

  start() {
    this.started = true;
    this.res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    this.write({
      type: "message_start",
      message: {
        id: `msg_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
        type: "message",
        role: "assistant",
        model: this.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: this.inputTokens, output_tokens: 0 },
      },
    });
    this.write({ type: "ping" });
  }

  blockStart(block) {
    const index = this.nextIndex++;
    this.write({ type: "content_block_start", index, content_block: block });
    return index;
  }

  ensureText() {
    if (this.textBlock === -1)
      this.textBlock = this.blockStart({ type: "text", text: "" });
    return this.textBlock;
  }

  ensureThinking() {
    if (this.thinkBlock === -1)
      this.thinkBlock = this.blockStart({ type: "thinking", thinking: "", signature: "" });
    return this.thinkBlock;
  }

  onChunk(chunk) {
    if (!this.started) this.start();
    const choice = chunk.choices?.[0];
    if (chunk.usage) {
      this.inputTokens = chunk.usage.prompt_tokens ?? this.inputTokens;
      this.outputTokens = chunk.usage.completion_tokens ?? this.outputTokens;
    }
    if (!choice) return;
    const delta = choice.delta || {};

    if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
      const i = this.ensureThinking();
      this.write({ type: "content_block_delta", index: i, delta: { type: "thinking_delta", thinking: delta.reasoning_content } });
    }
    if (typeof delta.content === "string" && delta.content) {
      const i = this.ensureText();
      this.write({ type: "content_block_delta", index: i, delta: { type: "text_delta", text: delta.content } });
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const key = typeof tc.index === "number" ? tc.index : this.toolBlocks.size;
        let blockIndex = this.toolBlocks.get(key);
        if (blockIndex === undefined) {
          // 关闭正在打开的文本/思考块（tool_use 前收尾）
          if (this.textBlock !== -1) {
            this.write({ type: "content_block_stop", index: this.textBlock });
            this.textBlock = -1;
          }
          if (this.thinkBlock !== -1) {
            this.write({ type: "content_block_stop", index: this.thinkBlock });
            this.thinkBlock = -1;
          }
          blockIndex = this.blockStart({ type: "tool_use", id: tc.id || `toolu_${randomUUID().slice(0, 12)}`, name: tc.function?.name || "", input: {} });
          this.toolBlocks.set(key, blockIndex);
        }
        const args = tc.function?.arguments ?? "";
        if (args) this.write({ type: "content_block_delta", index: blockIndex, delta: { type: "input_json_delta", partial_json: args } });
      }
    }
    if (choice.finish_reason) {
      this.stopReason = STOP_REASON[choice.finish_reason] || "end_turn";
    }
  }

  finish() {
    if (!this.started) this.start();
    if (this.thinkBlock !== -1) this.write({ type: "content_block_stop", index: this.thinkBlock });
    if (this.textBlock !== -1) this.write({ type: "content_block_stop", index: this.textBlock });
    for (const i of this.toolBlocks.values()) this.write({ type: "content_block_stop", index: i });
    this.write({
      type: "message_delta",
      delta: { stop_reason: this.stopReason, stop_sequence: null },
      usage: { output_tokens: this.outputTokens },
    });
    this.write({ type: "message_stop" });
    this.res.end();
  }
}

// ---------------------------------------------------------------------------
// 上游 SSE 解析（data: {...} 帧）
// ---------------------------------------------------------------------------
async function pumpUpstreamToAnthropic(upstreamBody, stream, signal) {
  const reader = upstreamBody.getReader();
  const decoder = new TextDecoder();
  let carry = "";
  const onAbort = () => reader.cancel().catch(() => {});
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      carry += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = carry.indexOf("\n")) !== -1) {
        const line = carry.slice(0, nl).replace(/\r$/, "");
        carry = carry.slice(nl + 1);
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const payload = trimmed.slice(5).trim();
        if (payload === "[DONE]") continue;
        try {
          const chunk = JSON.parse(payload);
          if (chunk?.error) throw new UpstreamError(500, JSON.stringify(chunk.error));
          stream.onChunk(chunk);
        } catch (e) {
          if (e instanceof UpstreamError) throw e;
          // 半截 JSON 不会出现（按行切），坏帧忽略
        }
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

// ---------------------------------------------------------------------------
// 非流式聚合
// ---------------------------------------------------------------------------
async function aggregateAnthropic(upstreamBody, model, signal) {
  const reader = upstreamBody.getReader();
  const decoder = new TextDecoder();
  let carry = "";
  const content = [];
  let textBuf = null;
  let thinkBuf = null;
  let toolBufs = new Map();
  let stopReason = "end_turn";
  let usage = { input_tokens: 0, output_tokens: 0 };

  const pushText = (t) => {
    if (!textBuf) { textBuf = { type: "text", text: "" }; content.push(textBuf); }
    textBuf.text += t;
  };
  const pushThink = (t) => {
    if (!thinkBuf) { thinkBuf = { type: "thinking", thinking: "", signature: "" }; content.push(thinkBuf); }
    thinkBuf.thinking += t;
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    carry += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = carry.indexOf("\n")) !== -1) {
      const line = carry.slice(0, nl).trim();
      carry = carry.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (payload === "[DONE]") continue;
      try {
        const chunk = JSON.parse(payload);
        if (chunk?.error) throw new UpstreamError(500, JSON.stringify(chunk.error));
        if (chunk.usage) usage = { input_tokens: chunk.usage.prompt_tokens ?? 0, output_tokens: chunk.usage.completion_tokens ?? 0 };
        const d = chunk.choices?.[0]?.delta;
        if (!d) continue;
        if (typeof d.reasoning_content === "string" && d.reasoning_content) pushThink(d.reasoning_content);
        if (typeof d.content === "string" && d.content) pushText(d.content);
        for (const tc of d.tool_calls || []) {
          const key = typeof tc.index === "number" ? tc.index : toolBufs.size;
          let tb = toolBufs.get(key);
          if (!tb) { tb = { type: "tool_use", id: tc.id || `toolu_${randomUUID().slice(0, 12)}`, name: tc.function?.name || "", input: "" }; toolBufs.set(key, tb); content.push(tb); }
          tb.input += tc.function?.arguments ?? "";
        }
        if (chunk.choices?.[0]?.finish_reason) stopReason = STOP_REASON[chunk.choices[0].finish_reason] || "end_turn";
      } catch { /* 忽略坏帧 */ }
    }
  }
  for (const tb of toolBufs.values()) { try { tb.input = JSON.parse(tb.input || "{}"); } catch { tb.input = {}; } }
  if (thinkBuf) { content.splice(content.indexOf(thinkBuf), 1); content.unshift(thinkBuf); }
  return {
    id: `msg_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage,
  };
}

// ---------------------------------------------------------------------------
// HTTP 服务
// ---------------------------------------------------------------------------
class UpstreamError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function writeAnthropicError(res, status, type, message) {
  if (res.headersSent) {
    try { res.end(`\nevent: error\ndata: ${JSON.stringify({ type: "error", error: { type, message } })}\n\n`); } catch {}
    return;
  }
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ type: "error", error: { type, message } }));
}

function checkAuth(req) {
  if (!API_KEY) return true;
  const h = req.headers;
  const key = (h["x-api-key"] || "").trim() ||
    String(h["authorization"] || "").replace(/^Bearer\s+/i, "").trim();
  return key === API_KEY;
}

async function readRequestBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);

  if (url.pathname === "/healthz") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, region: "cn", mainModel: MAIN_MODEL, smallModel: SMALL_MODEL }));
    return;
  }

  if (url.pathname === "/v1/models" || url.pathname === "/models") {
    const models = (FALLBACK_WORKBUDDY_MODELS || []).map((m) => ({ id: m.id, object: "model", name: m.name }));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: models }));
    return;
  }

  if (url.pathname !== "/v1/messages") {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "only /v1/messages is supported" } }));
    return;
  }
  if (req.method !== "POST") {
    writeAnthropicError(res, 405, "invalid_request_error", "POST only");
    return;
  }
  if (!checkAuth(req)) {
    writeAnthropicError(res, 401, "authentication_error", "invalid api key (set WBWB_API_KEY to require one)");
    return;
  }

  let anthropicBody;
  try {
    anthropicBody = JSON.parse(await readRequestBody(req));
  } catch {
    writeAnthropicError(res, 400, "invalid_request_error", "body is not valid JSON");
    return;
  }
  if (!anthropicBody?.model || !Array.isArray(anthropicBody.messages)) {
    writeAnthropicError(res, 400, "invalid_request_error", "model and messages are required");
    return;
  }

  const wantStream = anthropicBody.stream !== false;
  const openaiBody = anthropicToOpenAI(anthropicBody);
  const prepared = prepareChatBody(JSON.stringify(openaiBody), {});
  const controller = new AbortController();
  res.on("close", () => controller.abort());

  log(`-> ${openaiBody.model} | msgs=${openaiBody.messages.length} | tools=${openaiBody.tools?.length ?? 0} | stream=${wantStream}`);

  let credential;
  try {
    credential = await store.resolve();
  } catch (error) {
    writeAnthropicError(res, 401, "authentication_error", `没有可用的 WorkBuddy 凭据：${String(error.message || error)}`);
    return;
  }

  // 第一次请求
  let result = await client.chatStream(credential, prepared, controller.signal);

  // 11150：该模型不接受缺省（或当前）推理档位 -> 换档重试
  if (!result.ok && isReasoningEffortRejection(result.message)) {
    const obj = JSON.parse(prepared);
    delete obj.reasoning_effort;
    for (const effort of [DEFAULT_EFFORT, ...(DEFAULT_EFFORT === "low" ? ["high"] : ["low"])]) {
      log(`11150 -> retry with reasoning_effort=${effort}`);
      result = await client.chatStream(credential, JSON.stringify({ ...obj, reasoning_effort: effort }), controller.signal);
      if (result.ok) break;
      if (!isReasoningEffortRejection(result.message)) break;
    }
  }

  // 渠道校验救援梯队（与插件完全一致的三级，顺序不可换）：
  //   1. forceNeutralHead —— 把被扫描的消息开头挪到中性头之后（治"开头是指纹"）
  //   2. perturbChannelFingerprints —— 句边界插零宽空格（治"正文中段是指纹"）
  //   3. dense 版扰动 —— 词边界密集扰动
  // 2/3 都作用在 forced ?? prepared 上（保留中性头一起扰动）
  if (!result.ok && result.kind === "channel_reject" && !controller.signal.aborted) {
    const forced = forceNeutralHead(prepared);
    if (forced !== undefined) {
      log("channel_reject -> forceNeutralHead retry");
      result = await client.chatStream(credential, forced, controller.signal);
    }
    if (!result.ok && result.kind === "channel_reject" && !controller.signal.aborted) {
      const rescued = perturbChannelFingerprints(forced ?? prepared);
      if (rescued !== undefined) {
        log("channel_reject -> perturb retry (on forced head)");
        result = await client.chatStream(credential, rescued, controller.signal);
      }
    }
    if (!result.ok && result.kind === "channel_reject" && !controller.signal.aborted) {
      const dense = perturbChannelFingerprints(forced ?? prepared, true);
      if (dense !== undefined) {
        log("channel_reject -> dense perturb retry (on forced head)");
        result = await client.chatStream(credential, dense, controller.signal);
      }
    }
  }

  if (!result.ok) {
    const snippet = String(result.message || "").slice(0, 600);
    const status = result.kind === "overloaded" ? 529 : result.kind === "client" ? 400 : 502;
    log(`upstream fail: http=${result.status} kind=${result.kind} body=${snippet.slice(0, 200)}`);
    writeAnthropicError(res, status, result.kind === "overloaded" ? "overloaded_error" : "api_error",
      `workbuddy 上游失败（http ${result.status} / kind ${result.kind}）：${snippet}`);
    return;
  }

  try {
    if (wantStream) {
      const stream = new AnthropicStream(res, openaiBody.model);
      await pumpUpstreamToAnthropic(result.response.body, stream, controller.signal);
      stream.finish();
      log(`<- done (${stream.outputTokens} out / ${stream.inputTokens} in tokens)`);
    } else {
      const message = await aggregateAnthropic(result.response.body, openaiBody.model, controller.signal);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(message));
      log(`<- done (non-stream, ${message.usage.output_tokens} out)`);
    }
  } catch (error) {
    if (!controller.signal.aborted) {
      log("stream error:", String(error));
      writeAnthropicError(res, 502, "api_error", `stream error: ${String(error.message || error)}`);
    } else {
      try { res.end(); } catch {}
    }
  }
});

server.listen(PORT, "127.0.0.1", () => {
  log(`workbuddy-claude-proxy listening on http://127.0.0.1:${PORT}`);
  log(`region=cn  auth=${API_KEY ? "on" : "off"}  vault=${store.vaultDir()}`);
  log(`bundle=${bundleSource === VENDOR_BUNDLE ? "vendor（随文件夹分发）" : "DSH 插件安装目录"}`);
  log(`注意：main/small 只是 claude-* 模型名的映射兜底；CC GUI 里填的 workbuddy 模型 id（如 deepseek-v4-pro）会原样透传，不走映射`);
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    log("shutting down");
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  });
}
