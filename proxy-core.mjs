/**
 * workbuddy-proxy-app 内核：可启停的 WorkBuddy -> Claude(Anthropic) 协议代理。
 *
 * 从 workbuddy-claude-proxy/proxy.mjs 重构而来：
 *   - 配置由 startProxy(config, log) 传入（不再读环境变量）
 *   - 日志通过 log 回调输出（GUI 落盘 + 界面显示）
 *   - startProxy 返回 { port, stop }，可随时停启（热重启）
 *
 * 协议链路（与 proxy.mjs 完全一致）：
 *   Anthropic /v1/messages -> OpenAI /v2/chat/completions 翻译
 *   -> 复用 dsh-connect-workbuddy 插件传输层（凭据/设备身份/11128 救援梯队）
 *   -> copilot.tencent.com/v2/chat/completions (SSE)
 */

import http from "node:http";
import { randomUUID } from "node:crypto";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const CORE_DIR = path.dirname(fileURLToPath(import.meta.url));
const BUNDLE_FILENAME = "host-heartbeat-WSrMdV6b.js";

/** 加载传输层 bundle：vendor/ 优先（随应用分发），DSH 插件目录兜底（开发机）。 */
async function loadBundle() {
  const candidates = [
    path.join(CORE_DIR, "vendor", BUNDLE_FILENAME),
    path.join(process.env.DSH_HOME || path.join(os.homedir(), ".dsh"),
      "profiles", "desktop", "node_modules", "dsh-connect-workbuddy", "lib", BUNDLE_FILENAME),
  ];
  for (const candidate of candidates) {
    try {
      const bundle = await import(new URL(`file:///${candidate.replace(/\\/g, "/")}`).href);
      return { bundle, source: candidate === candidates[0] ? "vendor" : "dsh-plugin" };
    } catch { /* 尝试下一个 */ }
  }
  throw new Error(`无法加载传输层 bundle：${candidates.join(" ; ")}`);
}

// ---------------------------------------------------------------------------
// 纯函数：模型映射与协议翻译（与 proxy.mjs 相同）
// ---------------------------------------------------------------------------
function mapModel(model, mainModel, smallModel) {
  const m = String(model || "");
  if (/(^|[-_])haiku([-_]|$)/i.test(m)) return smallModel;
  if (/^claude/i.test(m)) return mainModel;
  return m; // workbuddy 真实模型 id 原样透传
}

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
    if (typeof content === "string") { out.push({ role, content }); continue; }
    if (!Array.isArray(content)) continue;

    if (role === "assistant") {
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
      }
      const m = { role: "assistant", content: textParts.join("\n") || null };
      if (toolCalls.length) m.tool_calls = toolCalls;
      out.push(m);
      continue;
    }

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

function anthropicToOpenAI(anthropicBody, cfg) {
  const obj = { model: mapModel(anthropicBody.model, cfg.mainModel, cfg.smallModel), messages: [], stream: true };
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
  if (anthropicBody.thinking?.type === "enabled") {
    const budget = anthropicBody.thinking.budget_tokens ?? 0;
    obj.reasoning_effort = budget >= 32768 ? "high" : "low";
  }
  obj.stream_options = { include_usage: true };
  return obj;
}

function isReasoningEffortRejection(message) {
  return typeof message === "string" && message.includes("11150") && message.includes("reasoning effort");
}

// ---------------------------------------------------------------------------
// OpenAI SSE -> Anthropic SSE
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
    this.toolBlocks = new Map();
    this.stopReason = "end_turn";
    this.started = false;
  }

  write(event) { this.res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`); }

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
        type: "message", role: "assistant", model: this.model, content: [],
        stop_reason: null, stop_sequence: null,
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

  ensureText() { if (this.textBlock === -1) this.textBlock = this.blockStart({ type: "text", text: "" }); return this.textBlock; }
  ensureThinking() { if (this.thinkBlock === -1) this.thinkBlock = this.blockStart({ type: "thinking", thinking: "", signature: "" }); return this.thinkBlock; }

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
          if (this.textBlock !== -1) { this.write({ type: "content_block_stop", index: this.textBlock }); this.textBlock = -1; }
          if (this.thinkBlock !== -1) { this.write({ type: "content_block_stop", index: this.thinkBlock }); this.thinkBlock = -1; }
          blockIndex = this.blockStart({ type: "tool_use", id: tc.id || `toolu_${randomUUID().slice(0, 12)}`, name: tc.function?.name || "", input: {} });
          this.toolBlocks.set(key, blockIndex);
        }
        const args = tc.function?.arguments ?? "";
        if (args) this.write({ type: "content_block_delta", index: blockIndex, delta: { type: "input_json_delta", partial_json: args } });
      }
    }
    if (choice.finish_reason) this.stopReason = STOP_REASON[choice.finish_reason] || "end_turn";
  }

  finish() {
    if (!this.started) this.start();
    if (this.thinkBlock !== -1) this.write({ type: "content_block_stop", index: this.thinkBlock });
    if (this.textBlock !== -1) this.write({ type: "content_block_stop", index: this.textBlock });
    for (const i of this.toolBlocks.values()) this.write({ type: "content_block_stop", index: i });
    this.write({ type: "message_delta", delta: { stop_reason: this.stopReason, stop_sequence: null }, usage: { output_tokens: this.outputTokens } });
    this.write({ type: "message_stop" });
    this.res.end();
  }
}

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
        }
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

async function aggregateAnthropic(upstreamBody, model, signal) {
  const reader = upstreamBody.getReader();
  const decoder = new TextDecoder();
  let carry = "";
  const content = [];
  let textBuf = null, thinkBuf = null;
  const toolBufs = new Map();
  let stopReason = "end_turn";
  let usage = { input_tokens: 0, output_tokens: 0 };
  const pushText = (t) => { if (!textBuf) { textBuf = { type: "text", text: "" }; content.push(textBuf); } textBuf.text += t; };
  const pushThink = (t) => { if (!thinkBuf) { thinkBuf = { type: "thinking", thinking: "", signature: "" }; content.push(thinkBuf); } thinkBuf.thinking += t; };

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
    type: "message", role: "assistant", model, content,
    stop_reason: stopReason, stop_sequence: null, usage,
  };
}

// ---------------------------------------------------------------------------
// 错误与工具函数
// ---------------------------------------------------------------------------
class UpstreamError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function writeAnthropicError(res, status, type, message) {
  if (res.headersSent) {
    try { res.end(`\nevent: error\ndata: ${JSON.stringify({ type: "error", error: { type, message } })}\n\n`); } catch {}
    return;
  }
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ type: "error", error: { type, message } }));
}

async function readRequestBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

// ---------------------------------------------------------------------------
// 可启停的代理实例
// ---------------------------------------------------------------------------
let bundleCache = null;

// 模型目录缓存：上游目录会随账号套餐/灰度变化，不能写死在代码里。
// 成功结果缓存 5 分钟，失败时退回内置列表并只缓存 30 秒，避免每个请求都打上游。
const MODEL_CACHE_TTL_MS = 5 * 60 * 1000;
const MODEL_FALLBACK_TTL_MS = 30 * 1000;
let modelCatalogCache = null;

function normalizeModel(m) {
  if (!m || typeof m.id !== "string" || !m.id) return null;
  const out = {
    id: m.id,
    name: typeof m.name === "string" && m.name ? m.name : m.id,
  };
  if (Number.isFinite(m.contextWindow)) out.contextWindow = m.contextWindow;
  if (Number.isFinite(m.maxTokens)) out.maxTokens = m.maxTokens;
  if (typeof m.descriptionZh === "string" && m.descriptionZh) out.description = m.descriptionZh;
  if (typeof m.supportsImages === "boolean") out.supportsImages = m.supportsImages;
  if (typeof m.supportsToolCall === "boolean") out.supportsToolCall = m.supportsToolCall;
  if (m.reasoning && Array.isArray(m.reasoning.supportedEfforts)) {
    out.supportedEfforts = m.reasoning.supportedEfforts;
  }
  return out;
}

function staticModelList(bundle) {
  return (bundle.w || []).map(normalizeModel).filter(Boolean);
}

/**
 * 读取当前账号的实时模型目录。
 * 优先调用上游 `/v3/config`（WorkBuddy 桌面端同款目录，含套餐/促销/推理档位等信息），
 * 凭据不可用或上游失败时退回 bundle 内置列表，保证代理仍可用。
 */
async function fetchModelCatalog({ bundle, client, store, log, key, force = false }) {
  const now = Date.now();
  if (!force && modelCatalogCache && modelCatalogCache.key === key) {
    const ttl = modelCatalogCache.source === "upstream" ? MODEL_CACHE_TTL_MS : MODEL_FALLBACK_TTL_MS;
    if (now - modelCatalogCache.at < ttl) return modelCatalogCache;
  }

  let models;
  let source = "upstream";
  try {
    const credential = await store.resolve();
    const roster = await client.fetchModels(credential, AbortSignal.timeout(8000));
    models = (Array.isArray(roster) ? roster : []).map(normalizeModel).filter(Boolean);
    if (!models.length) throw new Error("upstream model catalog is empty");
    if (log) log(`model catalog: ${models.length} models from WorkBuddy upstream`);
  } catch (error) {
    models = staticModelList(bundle);
    source = "fallback";
    if (log) log(`model catalog fallback (${String(error?.message || error)}); using bundled list`);
  }

  modelCatalogCache = { key, at: now, models, source };
  return modelCatalogCache;
}

export async function listModels(cfg = {}, force = false) {
  if (!bundleCache) bundleCache = await loadBundle();
  const { bundle } = bundleCache;
  const { nt: WorkBuddyUpstreamClient, F: WorkBuddyCredentialStore } = bundle;
  const client = new WorkBuddyUpstreamClient(() => {}, {}, {});
  const store = new WorkBuddyCredentialStore({
    region: cfg.region || "cn",
    refresh: (c) => client.refreshToken(c),
  });
  if (cfg.accountId) store.selectAccount(cfg.accountId);
  const key = `${cfg.region || "cn"}:${cfg.accountId || ""}`;
  const catalog = await fetchModelCatalog({ bundle, client, store, log: null, key, force });
  return catalog.models;
}

export async function startProxy(cfg, log) {
  if (!bundleCache) bundleCache = await loadBundle();
  const { bundle, source } = bundleCache;
  const {
    nt: WorkBuddyUpstreamClient,
    F: WorkBuddyCredentialStore,
    yt: prepareChatBody,
    vt: perturbChannelFingerprints,
    st: forceNeutralHead,
  } = bundle;

  const port = Number(cfg.port || 8790);
  const client = new WorkBuddyUpstreamClient((message) => log(`[upstream] ${message}`), {}, {});
  const store = new WorkBuddyCredentialStore({ region: cfg.region || "cn", refresh: (c) => client.refreshToken(c) });
  if (cfg.accountId) store.selectAccount(cfg.accountId);

  const checkAuth = (req) => {
    if (!cfg.apiKey) return true;
    const h = req.headers;
    const key = (h["x-api-key"] || "").trim() || String(h["authorization"] || "").replace(/^Bearer\s+/i, "").trim();
    return key === cfg.apiKey;
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);

    if (url.pathname === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, region: cfg.region || "cn", mainModel: cfg.mainModel, smallModel: cfg.smallModel }));
      return;
    }
    if (url.pathname === "/v1/models" || url.pathname === "/models") {
      const catalog = await fetchModelCatalog({
        bundle,
        client,
        store,
        log,
        key: `${cfg.region || "cn"}:${cfg.accountId || ""}:${port}`,
        force: url.searchParams.get("refresh") === "1",
      });
      const models = catalog.models.map((m) => ({
        object: "model",
        id: m.id,
        name: m.name,
        display_name: m.name,
        ...(m.contextWindow ? { context_window: m.contextWindow } : {}),
        ...(m.maxTokens ? { max_tokens: m.maxTokens } : {}),
        ...(m.description ? { description: m.description } : {}),
        ...(typeof m.supportsImages === "boolean" ? { supports_images: m.supportsImages } : {}),
        ...(typeof m.supportsToolCall === "boolean" ? { supports_tool_call: m.supportsToolCall } : {}),
        ...(m.supportedEfforts ? { supported_efforts: m.supportedEfforts } : {}),
      }));
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        "X-Model-Source": catalog.source,
      });
      res.end(JSON.stringify({ object: "list", data: models }));
      return;
    }
    if (url.pathname !== "/v1/messages") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "only /v1/messages is supported" } }));
      return;
    }
    if (req.method !== "POST") { writeAnthropicError(res, 405, "invalid_request_error", "POST only"); return; }
    if (!checkAuth(req)) { writeAnthropicError(res, 401, "authentication_error", "invalid api key"); return; }

    let anthropicBody;
    try { anthropicBody = JSON.parse(await readRequestBody(req)); }
    catch { writeAnthropicError(res, 400, "invalid_request_error", "body is not valid JSON"); return; }
    if (!anthropicBody?.model || !Array.isArray(anthropicBody.messages)) {
      writeAnthropicError(res, 400, "invalid_request_error", "model and messages are required");
      return;
    }

    const wantStream = anthropicBody.stream !== false;
    const openaiBody = anthropicToOpenAI(anthropicBody, cfg);
    const prepared = prepareChatBody(JSON.stringify(openaiBody), {});
    const controller = new AbortController();
    res.on("close", () => controller.abort());

    log(`-> ${openaiBody.model} | msgs=${openaiBody.messages.length} | tools=${openaiBody.tools?.length ?? 0} | stream=${wantStream}`);

    let credential;
    try { credential = await store.resolve(); }
    catch (error) {
      writeAnthropicError(res, 401, "authentication_error", `没有可用的 WorkBuddy 凭据：${String(error.message || error)}`);
      return;
    }

    let result = await client.chatStream(credential, prepared, controller.signal);

    // 11150：推理档位被拒 -> 换档重试
    if (!result.ok && isReasoningEffortRejection(result.message)) {
      const obj = JSON.parse(prepared);
      delete obj.reasoning_effort;
      const base = cfg.defaultEffort || "low";
      for (const effort of [base, ...(base === "low" ? ["high"] : ["low"])]) {
        log(`11150 -> retry with reasoning_effort=${effort}`);
        result = await client.chatStream(credential, JSON.stringify({ ...obj, reasoning_effort: effort }), controller.signal);
        if (result.ok) break;
        if (!isReasoningEffortRejection(result.message)) break;
      }
    }

    // 渠道校验三级救援（顺序不可换）：neutral head -> perturb -> dense perturb
    if (!result.ok && result.kind === "channel_reject" && !controller.signal.aborted) {
      const forced = forceNeutralHead(prepared);
      if (forced !== undefined) {
        log("channel_reject -> forceNeutralHead retry");
        result = await client.chatStream(credential, forced, controller.signal);
      }
      if (!result.ok && result.kind === "channel_reject" && !controller.signal.aborted) {
        const rescued = perturbChannelFingerprints(forced ?? prepared);
        if (rescued !== undefined) {
          log("channel_reject -> perturb retry");
          result = await client.chatStream(credential, rescued, controller.signal);
        }
      }
      if (!result.ok && result.kind === "channel_reject" && !controller.signal.aborted) {
        const dense = perturbChannelFingerprints(forced ?? prepared, true);
        if (dense !== undefined) {
          log("channel_reject -> dense perturb retry");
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
        log(`stream error: ${String(error.message || error)}`);
        writeAnthropicError(res, 502, "api_error", `stream error: ${String(error.message || error)}`);
      } else {
        try { res.end(); } catch {}
      }
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });

  log(`listening on http://127.0.0.1:${port}  (region=cn  auth=${cfg.apiKey ? "on" : "off"}  bundle=${source})`);

  return {
    port,
    stop: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
