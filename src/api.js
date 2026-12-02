import { MAX_DIAGNOSTIC_LOGS } from "./constants.js";
import { estimateTokens, stripEjsTemplates } from "./text.js";

const diagnosticLogs = [];

export function recordDiagnostic(entry) {
  const row = {
    at: Date.now(),
    kind: String(entry.kind || "update"),
    status: String(entry.status || "ok"), // "ok" | "error" | "skipped" | "budget"
    durationMs: Number(entry.durationMs) || 0,
    tokens: Number(entry.tokens) || 0,
    worldbookChars: Number(entry.worldbookChars) || 0,
    cardChars: Number(entry.cardChars) || 0,
    replyChars: Number(entry.replyChars) || 0,
    model: String(entry.model || ""),
    route: String(entry.route || ""),
    detail: String(entry.detail || "")
  };
  diagnosticLogs.unshift(row);
  if (diagnosticLogs.length > MAX_DIAGNOSTIC_LOGS) diagnosticLogs.length = MAX_DIAGNOSTIC_LOGS;
  return row;
}

export function getDiagnosticLogs() {
  return [...diagnosticLogs];
}

export function getLastTokenStats() {
  const found = diagnosticLogs.find((x) => x.tokens > 0 && x.status === "ok");
  return found || diagnosticLogs.find((x) => x.tokens > 0) || null;
}

export function clearDiagnosticLogs() {
  diagnosticLogs.length = 0;
}

/**
 * Per-turn hard budget fuse to guarantee sub-API calls never spiral out of control.
 */
export function createTurnBudget(cap = 3) {
  let state = { turnKey: "", used: 0, cap: Math.max(0, Math.round(Number(cap) || 0)) };
  return {
    reset(turnKey, nextCap) {
      const cleanCap = Number.isFinite(Number(nextCap)) ? Math.max(0, Math.round(Number(nextCap))) : state.cap;
      if (state.turnKey === turnKey) {
        state.cap = cleanCap;
        return;
      }
      state = { turnKey: String(turnKey || ""), used: 0, cap: cleanCap };
    },
    take(bypass = false) {
      if (bypass) return { allowed: true, used: state.used, cap: state.cap };
      if (state.cap <= 0 || state.used >= state.cap) {
        return { allowed: false, used: state.used, cap: state.cap };
      }
      state.used += 1;
      return { allowed: true, used: state.used, cap: state.cap };
    },
    snapshot() {
      return { ...state };
    }
  };
}

export function isSubApiConfigured(settings) {
  const api = settings?.api || {};
  return Boolean(String(api.apiurl || "").trim() && String(api.model || "").trim());
}

function normalizeEndpoint(rawUrl) {
  const u = String(rawUrl || "").trim().replace(/\/+$/, "");
  if (!u) return "";
  if (/\/chat\/completions$/i.test(u)) return u;
  return `${u}/chat/completions`;
}

function normalizeModelsEndpoint(rawUrl) {
  const u = String(rawUrl || "").trim().replace(/\/+$/, "");
  if (!u) return "";
  if (/\/models$/i.test(u)) return u;
  if (/\/chat\/completions$/i.test(u)) return u.replace(/\/chat\/completions$/i, "/models");
  return `${u}/models`;
}

function normalizeRelayBaseUrl(rawUrl) {
  return String(rawUrl || "")
    .trim()
    .replace(/\/chat\/completions\/?$/i, "")
    .replace(/\/+$/, "");
}

function extractTextContent(rawContent) {
  if (typeof rawContent === "string") return rawContent;
  if (Array.isArray(rawContent)) {
    return rawContent.map((p) => (typeof p === "string" ? p : String(p?.text || ""))).join("");
  }
  return "";
}

function isMaxTokensConflict(msg) {
  const s = String(msg || "").toLowerCase();
  return (
    (s.includes("max_tokens") && s.includes("max_completion_tokens")) ||
    s.includes("cannot be set at the same time") ||
    s.includes("unsupported parameter: 'max_tokens'")
  );
}

function isMaxTokensRangeErr(msg) {
  const s = String(msg || "").toLowerCase();
  return (
    s.includes("max_tokens") &&
    (s.includes("range") ||
      s.includes("exceed") ||
      s.includes("too large") ||
      s.includes("invalid") ||
      s.includes("less than") ||
      s.includes("<=") ||
      s.includes("maximum") ||
      s.includes("between") ||
      s.includes("limit") ||
      s.includes("上限") ||
      s.includes("范围") ||
      s.includes("超出") ||
      s.includes("不能超过") ||
      s.includes("大于"))
  );
}

function isErrorTextPayload(text) {
  const s = String(text || "").trim();
  return s.startsWith("[API 错误]") || s.startsWith("[API Error]") || /^API Error:/i.test(s);
}

export function buildReasoningPayload(api, variant = "primary") {
  const level = String(api?.reasoningEffort || "default").trim().toLowerCase();
  if (!level || level === "default" || variant === "strip") return {};
  const hint = `${api?.model || ""} ${api?.apiurl || ""}`.toLowerCase();
  const isDeepSeekOrArk = /deepseek|volces|ark\.|doubao/i.test(hint);
  const isQwenOrSilicon = /qwen|dashscope|aliyuncs|siliconflow/i.test(hint);
  if (level === "off") {
    if (variant === "alt_off") {
      return isDeepSeekOrArk
        ? { enable_thinking: false }
        : isQwenOrSilicon
          ? { reasoning_effort: "none" }
          : { enable_thinking: false };
    }
    return isDeepSeekOrArk
      ? { thinking: { type: "disabled" } }
      : isQwenOrSilicon
        ? { enable_thinking: false }
        : { reasoning_effort: "none" };
  }
  if (level === "low" || level === "medium" || level === "high" || level === "max") {
    return { reasoning_effort: level };
  }
  return {};
}

function isReasoningParamErr(msg) {
  const s = String(msg || "");
  return (
    /(reasoning_effort|enable_thinking|thinking)/i.test(s) &&
    /(unsupported|unknown|unrecognized|invalid|unexpected|not allowed|extra_forbidden|does not support|不支持|无效|未知)/i.test(s)
  );
}

function parseExtraBodyJson(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  let parsed;
  try {
    parsed = JSON.parse(s);
  } catch {
    throw new Error('附加请求体参数（extraBody）必须是合法的 JSON 对象，例如 {"enable_thinking":false}');
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error('附加请求体参数（extraBody）必须是 JSON 对象，例如 {"enable_thinking":false}');
  }
  return parsed;
}

async function fetchDirectOnce(api, messages, maxTokens, signal, opts = {}) {
  const url = normalizeEndpoint(api.apiurl);
  const headers = { "Content-Type": "application/json" };
  if (api.key && String(api.key).trim()) {
    headers.Authorization = `Bearer ${String(api.key).trim()}`;
  }
  const body = {
    model: String(api.model).trim(),
    messages,
    stream: false
  };
  if (api.sendTemperature !== false) {
    body.temperature = Number.isFinite(Number(api.temperature)) ? Number(api.temperature) : 0.5;
  }
  if (maxTokens != null && Number(maxTokens) > 0) {
    body.max_tokens = Math.round(Number(maxTokens));
  }
  Object.assign(body, buildReasoningPayload(api, opts.reasoningVariant || "primary"));
  const extra = parseExtraBodyJson(api.extraBody);
  if (extra) {
    Object.assign(body, extra);
  }

  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal
  });
  const rawText = await res.text();
  let data = null;
  try {
    data = JSON.parse(rawText);
  } catch {}

  if (!res.ok) {
    const errMsg = data?.error?.message || data?.message || rawText.slice(0, 260) || `HTTP ${res.status}`;
    const err = new Error(errMsg);
    err.status = res.status;
    throw err;
  }

  if (!data && /^\s*</.test(rawText)) {
    throw new Error("副 API 返回了网页 HTML 而非 JSON，请检查 API 地址末尾是否缺少 /v1");
  }

  const choice = data?.choices?.[0];
  const content = extractTextContent(choice?.message?.content ?? choice?.text ?? "");
  const reasoning = extractTextContent(choice?.message?.reasoning_content ?? choice?.message?.reasoning ?? "");
  const finishReason = String(choice?.finish_reason || "");
  const str = content.trim();
  if (!str) {
    if (reasoning.trim()) {
      if (opts.kind === "test") {
        return { text: '{"ok":true}', truncated: finishReason === "length", reasoningOnly: true };
      }
      throw new Error(
        "副 API 仅输出了思考过程（reasoning_content），正文为空——请将最大输出 Token 调至 8192~16384 或关闭模型的深度思考"
      );
    }
    throw new Error("副 API 返回内容为空");
  }
  if (isErrorTextPayload(str)) throw new Error(`接口返回错误: ${str}`);
  return { text: str, truncated: finishReason === "length", reasoningOnly: false };
}

async function callViaTavernRelayOnce(host, api, messages, maxTokens, timeoutMs = 90000) {
  const th = host.getTH?.();
  if (!th || typeof th.generateRaw !== "function") {
    throw new Error("未检测到酒馆转发接口（TavernHelper.generateRaw），请在「接口」开启直连模式");
  }
  // CRITICAL: Pass non-empty ordered_prompts + max_chat_history: 0 so ST NEVER injects main chat history!
  // Strip raw EJS tags (<% ... %>) so TavernHelper/ST-Prompt-Template never compiles broken worldbook/prose scripts!
  const orderedPrompts = messages.map((m) => ({
    role: m.role || "user",
    content: stripEjsTemplates(String(m.content || ""))
  }));
  const customApi = {
    apiurl: normalizeRelayBaseUrl(api.apiurl),
    key: String(api.key || "").trim(),
    model: String(api.model).trim()
  };
  if (api.sendTemperature !== false) {
    customApi.temperature = Number.isFinite(Number(api.temperature)) ? Number(api.temperature) : 0.5;
  }
  if (maxTokens != null && Number(maxTokens) > 0) {
    customApi.max_tokens = Math.round(Number(maxTokens));
  }

  const genId = `nl4_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  let timer = null;
  let raw;
  try {
    raw = await Promise.race([
      th.generateRaw({
        generation_id: genId,
        ordered_prompts: orderedPrompts,
        custom_api: customApi,
        max_chat_history: 0,
        should_stream: false,
        should_silence: true
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          try {
            th.stopGenerationById?.(genId);
          } catch {}
          const err = new Error(`请求超时（>${Math.round(timeoutMs / 1000)}s）`);
          err.name = "AbortError";
          reject(err);
        }, timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  const str = String(raw || "").trim();
  if (!str) throw new Error("副 API 转发返回为空");
  if (/^\s*</.test(str)) {
    throw new Error("副 API 转发返回了网页 HTML 而非 JSON，请检查 API 地址是否正确");
  }
  if (isErrorTextPayload(str)) throw new Error(`接口返回错误: ${str}`);
  return { text: str, truncated: false, reasoningOnly: false };
}

/**
 * Call secondary API ONLY. NEVER falls back to SillyTavern's main chat model!
 */
export async function callSubApi(host, settings, messages, opts = {}) {
  const started = Date.now();
  const kind = opts.kind || "update";
  const tokens = estimateTokens(messages);

  if (!isSubApiConfigured(settings)) {
    recordDiagnostic({
      kind,
      status: "skipped",
      tokens: 0,
      detail: "未配置副 API（已跳过，绝不调用主模型）"
    });
    return { ok: false, skipped: true, reason: "未配置副 API（请在「接口」填写接口地址与模型）" };
  }

  if (opts.budget) {
    const gate = opts.budget.take(Boolean(opts.bypassBudget));
    if (!gate.allowed) {
      recordDiagnostic({
        kind,
        status: "budget",
        tokens: 0,
        detail: `已达本轮上限 ${gate.used}/${gate.cap} 次，已熔断`
      });
      return { ok: false, skipped: true, budgetBlocked: true, reason: `已达本轮上限 ${gate.used}/${gate.cap}` };
    }
  }

  const api = settings.api;
  const route = api.direct !== false ? "直连" : "酒馆转发";
  const timeoutMs = Math.max(15, Math.min(240, Number(api.timeoutSec) || 90)) * 1000;
  let maxTokens = opts.maxTokens != null ? opts.maxTokens : Number(api.maxTokens) || 4096;

  const execOnce = async (mt, reasoningVariant = "primary") => {
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      if (api.direct !== false) {
        return await fetchDirectOnce(api, messages, mt, controller?.signal, { kind, reasoningVariant });
      }
      return await callViaTavernRelayOnce(host, api, messages, mt, timeoutMs);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  try {
    let result;
    try {
      result = await execOnce(maxTokens, "primary");
    } catch (err) {
      const msg = String(err?.message || err);
      if (isMaxTokensConflict(msg)) {
        result = await execOnce(null, "primary");
      } else if (isMaxTokensRangeErr(msg) && maxTokens != null) {
        try {
          result = await execOnce(null, "primary");
        } catch (omitErr) {
          if (maxTokens > 8192) {
            result = await execOnce(8192, "primary");
          } else {
            throw omitErr;
          }
        }
      } else if (
        api.direct !== false &&
        api.reasoningEffort &&
        api.reasoningEffort !== "default" &&
        isReasoningParamErr(msg)
      ) {
        if (api.reasoningEffort === "off") {
          try {
            result = await execOnce(maxTokens, "alt_off");
          } catch (altErr) {
            if (isReasoningParamErr(altErr?.message || altErr)) {
              result = await execOnce(maxTokens, "strip");
            } else {
              throw altErr;
            }
          }
        } else {
          result = await execOnce(maxTokens, "strip");
        }
      } else if (err?.status === 429 && !opts.noRetry429) {
        await new Promise((r) => setTimeout(r, 1200));
        result = await execOnce(maxTokens, "primary");
      } else {
        throw err;
      }
    }

    const text = result.text;
    const truncated = Boolean(result.truncated);
    const reasoningOnly = Boolean(result.reasoningOnly);
    const durationMs = Date.now() - started;
    recordDiagnostic({
      kind,
      status: "ok",
      durationMs,
      tokens,
      worldbookChars: opts.worldbookChars || 0,
      cardChars: opts.cardChars || 0,
      replyChars: opts.replyChars || 0,
      model: api.model,
      route,
      detail: truncated
        ? `成功但输出被截断（返回 ${text.length} 字，建议在「接口」调大最大输出 Token）`
        : `成功（返回 ${text.length} 字）`
    });
    return { ok: true, text, truncated, reasoningOnly, tokens, durationMs, route };
  } catch (err) {
    const durationMs = Date.now() - started;
    let reason = err?.name === "AbortError" ? `请求超时（>${Math.round(timeoutMs / 1000)}s）` : String(err?.message || err);
    if (reason.trim() === "<none>" && durationMs >= 100000) {
      reason += "（疑似上游/反代约 120s 网关超时断流，建议压低输入 Token 或调低思考程度）";
    }
    if (api.direct !== false && /failed to fetch|networkerror|load failed|cors/i.test(reason)) {
      reason += "（疑似浏览器跨域 CORS 拦截，请在「接口」关闭「浏览器直连」改走酒馆转发）";
    }
    recordDiagnostic({
      kind,
      status: "error",
      durationMs,
      tokens,
      worldbookChars: opts.worldbookChars || 0,
      cardChars: opts.cardChars || 0,
      replyChars: opts.replyChars || 0,
      model: api.model,
      route,
      detail: reason
    });
    return { ok: false, error: reason, tokens, durationMs, route };
  }
}

export async function testSubApiConnection(host, settings) {
  return await callSubApi(
    host,
    settings,
    [
      { role: "system", content: "You are a connectivity test. Reply with a single JSON object: {\"ok\":true}" },
      { role: "user", content: "ping" }
    ],
    { kind: "test", bypassBudget: true, maxTokens: 1024, noRetry429: true }
  );
}

/**
 * Fetch available model IDs from GET {apiurl}/models (or TavernHelper.getModelList when relay mode is used).
 */
export async function fetchModelList(host, settings) {
  const api = settings?.api || {};
  const rawUrl = String(api.apiurl || "").trim();
  if (!rawUrl) {
    return { ok: false, models: [], error: "请先填写 API 地址" };
  }

  // Try TavernHelper.getModelList first when using relay mode
  if (api.direct === false) {
    const th = host?.getTH?.();
    if (th && typeof th.getModelList === "function") {
      try {
        const list = await th.getModelList({ apiurl: rawUrl, key: String(api.key || "").trim() });
        if (Array.isArray(list) && list.length) {
          const ids = list
            .map((x) => (typeof x === "string" ? x : x?.id || x?.name || ""))
            .filter(Boolean)
            .sort();
          if (ids.length) return { ok: true, models: Array.from(new Set(ids)) };
        }
      } catch {}
    }
  }

  const url = normalizeModelsEndpoint(rawUrl);
  const headers = {};
  if (api.key && String(api.key).trim()) {
    headers.Authorization = `Bearer ${String(api.key).trim()}`;
  }

  try {
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 20000) : null;
    try {
      const res = await fetch(url, { method: "GET", headers, signal: controller?.signal });
      const text = await res.text();
      if (!res.ok) {
        return { ok: false, models: [], error: `HTTP ${res.status}: ${text.slice(0, 160)}` };
      }
      const data = JSON.parse(text);
      const rawList = Array.isArray(data?.data)
        ? data.data
        : Array.isArray(data?.models)
          ? data.models
          : Array.isArray(data)
            ? data
            : [];
      const ids = rawList
        .map((m) => (typeof m === "string" ? m : String(m?.id || m?.name || "").replace(/^models\//, "")))
        .filter(Boolean)
        .sort();
      const unique = Array.from(new Set(ids));
      if (!unique.length) return { ok: false, models: [], error: "接口返回的模型列表为空" };
      return { ok: true, models: unique };
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch (err) {
    let errMsg = err?.name === "AbortError" ? "获取模型列表超时" : String(err?.message || err);
    if (api.direct !== false && /failed to fetch|networkerror|load failed|cors/i.test(errMsg)) {
      errMsg += "（疑似浏览器跨域 CORS 拦截，请在「接口」关闭「浏览器直连」改走酒馆转发）";
    }
    return {
      ok: false,
      models: [],
      error: errMsg
    };
  }
}

/**
 * Strip markdown fences, prose wrappers, and repair truncated JSON (Gemini 3.8f / Flash friendly).
 */
export function repairTruncatedJson(raw) {
  let s = String(raw || "").trim();
  if (!s) return "";
  // Remove trailing incomplete escape
  if (s.endsWith("\\")) s = s.slice(0, -1);

  let inStr = false;
  let esc = false;
  const stack = [];
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) {
        esc = false;
      } else if (ch === "\\") {
        esc = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
    } else if (ch === "{") {
      stack.push("}");
    } else if (ch === "[") {
      stack.push("]");
    } else if (ch === "}" || ch === "]") {
      if (stack.length && stack[stack.length - 1] === ch) stack.pop();
    }
  }

  let fixed = s;
  if (inStr) fixed += '"';
  fixed = fixed.replace(/,\s*$/, "");
  // If ending right after a colon (e.g., `"key":`), append null
  if (/:\s*$/.test(fixed)) fixed += "null";
  while (stack.length) {
    fixed = fixed.replace(/,\s*$/, "");
    fixed += stack.pop();
  }
  return fixed;
}

export function parseJsonRobust(raw) {
  let text = String(raw || "").trim();
  if (!text) return { ok: false, error: "空响应" };

  // Strip reasoning tags if model leaked them
  text = text.replace(/<\s*(think_nya|think|thinking|thought|reasoning)(?=[\s>/])[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, "").trim();

  // Extract fenced JSON block if present (including unclosed fence)
  const fenceClosed = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceClosed) {
    text = fenceClosed[1].trim();
  } else {
    const fenceOpen = text.match(/```(?:json)?\s*([\s\S]*)$/i);
    if (fenceOpen) text = fenceOpen[1].trim();
  }

  const firstBrace = text.indexOf("{");
  const firstBracket = text.indexOf("[");
  let start = -1;
  if (firstBrace !== -1 && (firstBracket === -1 || firstBrace < firstBracket)) start = firstBrace;
  else if (firstBracket !== -1) start = firstBracket;
  if (start === -1) return { ok: false, error: "未找到 JSON 起始符号" };

  let candidate = text.slice(start);
  const lastBrace = candidate.lastIndexOf("}");
  const lastBracket = candidate.lastIndexOf("]");
  const end = Math.max(lastBrace, lastBracket);
  const trimmedCandidate = end > 0 ? candidate.slice(0, end + 1) : candidate;

  const attempts = [
    trimmedCandidate,
    trimmedCandidate.replace(/,\s*([}\]])/g, "$1"),
    repairTruncatedJson(candidate.replace(/,\s*([}\]])/g, "$1"))
  ];

  for (const attempt of attempts) {
    if (!attempt) continue;
    try {
      const parsed = JSON.parse(attempt);
      if (parsed && typeof parsed === "object") {
        return { ok: true, data: parsed };
      }
    } catch {}
  }
  return { ok: false, error: "JSON 解析失败（含截断修复）" };
}
