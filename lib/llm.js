/**
 * llm.js — 上游模型调用的**传输层**（零依赖）。
 *
 * 为什么单独抽出来：教练现在有两种调用形态——
 *   ① 单发调用（`callAgentLLM`）：一次请求一次回答，用于辅助 agent（写暴力解 / 抽契约 / 路由判断）；
 *   ② 工具循环（`agentloop.js`）：多轮请求，模型可以在中间调工具。
 * 两者的 HTTP/SSE/错误重试逻辑是同一份，混在 server.js 里会让工具循环没法独立测试。
 *
 * 本模块只做"把请求发出去、把流解析成结构化结果"这一件事：
 *   - OpenAI 兼容（含 DeepSeek）与 Anthropic 两种协议；
 *   - 流式 SSE 与非流式 JSON 两种返回；
 *   - **工具调用（function calling）**：把增量分片的 tool_calls 累积成完整调用；
 *   - 上游不认识某个可选字段时的降级重试（max_tokens / stream_options / tools）。
 * 它不关心题面、不关心提示词、不关心会话——那些属于上层。
 */

'use strict';

const { setTimeout: sleep } = require('node:timers/promises');
const { modelHttpFailureCategory, emitModelEvent, tagModelFailure, getModelFailureCategory } = require('./research-diagnostics');

/** 上游返回的助手消息（OpenAI 消息形状；Anthropic 响应会被归一化成这个形状） */
function emptyMessage() {
  return { role: 'assistant', content: '', reasoning: '', toolCalls: [], finishReason: '' };
}

/**
 * 把增量到达的 tool_calls 分片累积成完整调用。
 * 协议事实：首片带 `index` + `id` + `function.name`，后续片只带 `index` + `function.arguments` 的片段。
 * 也有服务商一次给全（非流式或不分片），所以两条路都要接。
 */
function accumulateToolCalls(acc, deltas) {
  if (!Array.isArray(deltas)) return;
  for (const d of deltas) {
    if (!d) continue;
    const idx = Number.isInteger(d.index) ? d.index : acc.length;
    while (acc.length <= idx) acc.push({ id: '', name: '', args: '' });
    const slot = acc[idx];
    if (d.id) slot.id = d.id;
    const fn = d.function || d;
    if (fn && fn.name) slot.name = fn.name;
    if (fn && typeof fn.arguments === 'string') slot.args += fn.arguments;
    else if (fn && fn.arguments && typeof fn.arguments === 'object') slot.args += JSON.stringify(fn.arguments);
  }
}

/** 解析一份"完整助手消息"里的 tool_calls（非流式通道） */
function readToolCalls(message) {
  const out = [];
  const list = (message && message.tool_calls) || [];
  for (const tc of list) {
    if (!tc) continue;
    const fn = tc.function || {};
    out.push({
      id: String(tc.id || ''),
      name: String(fn.name || ''),
      args: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments || {})
    });
  }
  return out;
}

/* ---------------- Anthropic ↔ OpenAI 消息归一化 ---------------- */

/**
 * 把内部（OpenAI 形状）的消息转成 Anthropic v1/messages 的 messages 数组。
 * 关键差异：Anthropic 的 tool_result 必须放在 **user** 消息的 content 块里，
 * 而且角色必须严格交替——所以连续的 user 消息要合并。
 */
function toAnthropicMessages(messages) {
  const out = [];
  const push = (role, blocks) => {
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: blocks });
  };
  for (const m of messages) {
    if (!m || m.role === 'system') continue;
    if (m.role === 'tool') {
      push('user', [{ type: 'tool_result', tool_use_id: m.toolCallId || '', content: String(m.content || '') }]);
      continue;
    }
    if (m.role === 'assistant') {
      const blocks = [];
      if (String(m.content || '').trim()) blocks.push({ type: 'text', text: String(m.content) });
      for (const tc of (m.toolCalls || [])) {
        let input = {};
        try { input = JSON.parse(tc.args || '{}'); } catch { input = { __raw: tc.args }; }
        blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input });
      }
      if (blocks.length) push('assistant', blocks);
      continue;
    }
    push('user', [{ type: 'text', text: String(m.content || '') }]);
  }
  return out;
}

/* ---------------- 请求构造 ---------------- */

function joinUrl(base, tail) {
  const b = String(base || '').replace(/\/+$/, '');
  return b + '/' + String(tail || '').replace(/^\/+/, '');
}

/**
 * 构造上游请求。返回 { url, headers, body, anthropic }。
 * @param {object} o provider / model / messages / system / tools / maxTokens / stream
 */
function buildRequest(o) {
  const provider = o.provider || {};
  const extra = provider.extraHeaders || {};
  const stream = o.stream !== false && provider.stream !== false;
  const maxTokens = (o.maxTokens != null && o.maxTokens > 0) ? o.maxTokens : 0;

  if (provider.type === 'anthropic') {
    const body = {
      model: o.model,
      max_tokens: maxTokens > 0 ? maxTokens : 8192,
      stream,
      messages: toAnthropicMessages(o.messages || [])
    };
    if (o.system) body.system = o.system;
    if (o.tools && o.tools.length) body.tools = o.tools.map((t) => ({
      name: t.name, description: t.description, input_schema: t.parameters || { type: 'object', properties: {} }
    }));
    return {
      url: joinUrl(provider.baseUrl, 'v1/messages'),
      headers: Object.assign({
        'content-type': 'application/json',
        'x-api-key': provider.apiKey || '',
        'anthropic-version': '2023-06-01'
      }, extra),
      body,
      anthropic: true
    };
  }

  const messages = [];
  if (o.system) messages.push({ role: 'system', content: o.system });
  for (const m of (o.messages || [])) {
    if (!m || m.role === 'system') continue;
    if (m.role === 'assistant') {
      const mm = { role: 'assistant', content: m.content || '' };
      if (m.toolCalls && m.toolCalls.length) {
        mm.tool_calls = m.toolCalls.map((tc) => ({
          id: tc.id, type: 'function', function: { name: tc.name, arguments: tc.args || '{}' }
        }));
        if (!mm.content) mm.content = null;
      }
      if (!String(mm.content || '').trim() && !mm.tool_calls) continue;
      messages.push(mm);
      continue;
    }
    if (m.role === 'tool') {
      messages.push({ role: 'tool', tool_call_id: m.toolCallId || '', content: String(m.content || '') });
      continue;
    }
    messages.push({ role: 'user', content: m.content });
  }
  const body = Object.assign({ model: o.model, stream, messages },
    maxTokens > 0 ? { max_tokens: maxTokens } : {});
  // 关思考（便宜路径）：实测 DeepSeek 的 `reasoning_effort:'none'` 在**流式**下也有效
  // （.probe/verify-stream-cap.js：cap512 时 finish=stop / 正文 990 字符 / 思考 0；不关则正文 0 字符）。
  // 别的写法（thinking:{type:'disabled'} / enable_thinking:false / minimal …）一律被忽略，别改。
  if (o.reasoningEffort) body.reasoning_effort = o.reasoningEffort;
  if (o.tools && o.tools.length) {
    body.tools = o.tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.parameters || { type: 'object', properties: {} } }
    }));
    body.tool_choice = o.toolChoice || 'auto';
  }
  return {
    url: joinUrl(provider.baseUrl, 'chat/completions'),
    headers: Object.assign({
      'content-type': 'application/json',
      authorization: 'Bearer ' + (provider.apiKey || '')
    }, extra),
    body,
    anthropic: false
  };
}

/* ---------------- SSE 解析 ---------------- */

const SSE_FAILURE = new Map([
  ['authentication_error', 'authentication'], ['invalid_api_key', 'authentication'],
  ['permission_error', 'authentication'], ['rate_limit_error', 'rate_limited'],
  ['rate_limit_exceeded', 'rate_limited'], ['insufficient_quota', 'rate_limited'],
  ['overloaded_error', 'upstream_unavailable'], ['api_error', 'upstream_unavailable'],
  ['server_error', 'upstream_unavailable'], ['invalid_request_error', 'rejected_request']
]);

function streamError(body) {
  const error = body && body.error;
  const category = SSE_FAILURE.get(error?.code) || SSE_FAILURE.get(error?.type) || 'invalid_response';
  const text = typeof error === 'string' ? error : error?.message || error?.type;
  return tagModelFailure(new Error(text || '上游返回错误'), category);
}

/**
 * 解析上游响应（SSE 或非流式 JSON），回调事件：
 *   delta {text} · reasoningDelta {text} · usage {…} · finish {reason}
 * @param {Response} res fetch 响应
 * @param {(ev: object) => void} emit 事件回调
 */
async function pumpResponse(res, onEvent) {
  let received = false;
  const emit = (event) => {
    received = true;
    onEvent(event);
  };
  if (!res.ok) throw tagModelFailure(new Error(await errorText(res)), modelHttpFailureCategory(res.status));
  const ct = res.headers.get('content-type') || '';
  if (!ct.includes('text/event-stream')) {
    const text = await res.text();
    let j = null;
    try { j = JSON.parse(text); }
    catch { throw tagModelFailure(new Error('上游返回了无法解析的内容'), 'invalid_response'); }
    if (j && j.type === 'message') {                       // Anthropic 非流式
      for (const b of (j.content || [])) {
        if (b.type === 'text') emit({ type: 'delta', text: b.text });
        else if (b.type === 'thinking') emit({ type: 'reasoningDelta', text: b.thinking });
        else if (b.type === 'tool_use') emit({ type: 'toolCall', call: { id: b.id, name: b.name, args: JSON.stringify(b.input || {}) } });
      }
      if (j.usage) emit({ type: 'usage', promptTokens: j.usage.input_tokens, completionTokens: j.usage.output_tokens });
      emit({ type: 'finish', reason: j.stop_reason || '' });
      return;
    }
    const msg = j && j.choices && j.choices[0] && j.choices[0].message;
    if (msg) {                                             // OpenAI 非流式
      if (msg.content) emit({ type: 'delta', text: msg.content });
      if (msg.reasoning_content) emit({ type: 'reasoningDelta', text: msg.reasoning_content });
      for (const tc of readToolCalls(msg)) emit({ type: 'toolCall', call: tc });
      if (j.usage) emit({ type: 'usage', promptTokens: j.usage.prompt_tokens, completionTokens: j.usage.completion_tokens });
      emit({ type: 'finish', reason: (j.choices[0].finish_reason) || '' });
      return;
    }
    throw tagModelFailure(new Error('上游返回了无法识别的响应格式'), 'invalid_response');
  }

  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let pendingEvent = null;
  let finished = false;
  // Anthropic 的 content_block_start 会带完整 tool_use（input 是空对象），参数在后续 input_json_delta 里增量给
  const anthTool = new Map();

  const handleData = (data) => {
    // `[DONE]` 只是"流结束"的哨兵，**不能**用它把真正的 finish_reason 冲掉。
    // 真实事故（e2e 的"被截断且正文为空 → 去掉上限重试"用例抓到的）：OpenAI 兼容服务商
    // 先发 `finish_reason:"length"`，再发 `data: [DONE]`；旧写法在 [DONE] 时又 emit 了一次
    // reason='' 的 finish，于是 acc.finishReason 变成空字符串 → 截断重试的判定永远不成立，
    // 「预算被思考吃光」的场景再也救不回来（而且是静默失效）。
    if (data === '[DONE]') { if (!finished) emit({ type: 'finish', reason: '' }); finished = true; return; }
    let j = null;
    try { j = JSON.parse(data); } catch { return; }
    if (!j) return;

    // ---- Anthropic ----
    if (j.type === 'content_block_start' && j.content_block) {
      const cb = j.content_block;
      if (cb.type === 'tool_use') anthTool.set(j.index, { id: cb.id, name: cb.name, args: '' });
      return;
    }
    if (j.type === 'content_block_delta' && j.delta) {
      const d = j.delta;
      if (d.type === 'text_delta' && d.text) emit({ type: 'delta', text: d.text });
      else if (d.type === 'thinking_delta' && d.thinking) emit({ type: 'reasoningDelta', text: d.thinking });
      else if (d.type === 'input_json_delta') {
        const slot = anthTool.get(j.index);
        if (slot) slot.args += (d.partial_json || '');
      }
      return;
    }
    if (j.type === 'content_block_stop') {
      const slot = anthTool.get(j.index);
      if (slot) { emit({ type: 'toolCall', call: slot }); anthTool.delete(j.index); }
      return;
    }
    if (j.type === 'message_start' && j.message && j.message.usage) {
      emit({ type: 'usage', promptTokens: j.message.usage.input_tokens });
      return;
    }
    if (j.type === 'message_delta') {
      if (j.usage && j.usage.output_tokens != null) emit({ type: 'usage', completionTokens: j.usage.output_tokens });
      if (j.delta && j.delta.stop_reason) { emit({ type: 'finish', reason: j.delta.stop_reason }); finished = true; }
      return;
    }
    if (j.type === 'message_stop') { emit({ type: 'finish', reason: '' }); finished = true; return; }
    if (j.type === 'error' || j.error) throw streamError(j);

    // ---- OpenAI 兼容 ----
    if (j.choices && j.choices[0]) {
      const d = j.choices[0].delta || {};
      if (d.content) emit({ type: 'delta', text: d.content });
      if (d.reasoning_content) emit({ type: 'reasoningDelta', text: d.reasoning_content });
      if (d.tool_calls) {
        // 流式分片：累积后由上层合并；这里直接透传分片，上层用 accumulateToolCalls 累积
        emit({ type: 'toolCallDelta', deltas: d.tool_calls });
      }
      if (j.choices[0].finish_reason) { emit({ type: 'finish', reason: j.choices[0].finish_reason }); finished = true; }
    }
    if (j.usage) {
      emit({
        type: 'usage', promptTokens: j.usage.prompt_tokens, completionTokens: j.usage.completion_tokens,
        cacheHitTokens: j.usage.prompt_cache_hit_tokens, cacheMissTokens: j.usage.prompt_cache_miss_tokens
      });
    }
  };

  const processLine = (line) => {
    const l = line.replace(/\r$/, '');
    if (!l || l.startsWith(':')) return;
    if (l.startsWith('event:')) { pendingEvent = l.slice(6).trim(); return; }
    if (l.startsWith('data:')) {
      const data = l.slice(5).trim();
      if (pendingEvent === 'error' && data) {
        pendingEvent = null;
        let j = null; try { j = JSON.parse(data); } catch { /* ignore */ }
        throw streamError(j);
      }
      pendingEvent = null;
      handleData(data);
    }
  };

  const readWithTimeout = (ms) => {
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('__STALL__')), ms); });
    return Promise.race([reader.read(), timeout]).finally(() => clearTimeout(timer));
  };

  try {
    while (true) {
      let step;
      try {
        step = await readWithTimeout(finished ? 2500 : 600000);
      } catch (e) {
        if (e.message !== '__STALL__') throw e;
        if (finished) break; // 已收到结束标记，上游没有关闭连接。
        throw tagModelFailure(new Error('上游流式响应长时间无数据'), 'timeout');
      }
      if (step.done) break;
      buf += dec.decode(step.value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        processLine(line);
      }
    }
    buf += dec.decode();
    if (buf.trim()) processLine(buf.trim());
    if (!received) throw tagModelFailure(new Error('上游返回了无法识别的流式响应'), 'invalid_response');
  } finally {
    try { await reader.cancel(); } catch { /* ignore */ }
    reader.releaseLock();
  }
}

/** 从错误响应里尽量提取可读信息（服务商的报错文本对用户有诊断价值） */
async function errorText(res) {
  try {
    const text = await res.text();
    try {
      const j = JSON.parse(text);
      if (j && j.error) {
        if (typeof j.error === 'string') return j.error;
        if (j.error.message) return j.error.message;
        return JSON.stringify(j.error);
      }
      if (j && j.message) return j.message;
    } catch { /* 非 JSON */ }
    return text.slice(0, 400);
  } catch {
    return 'HTTP ' + res.status;
  }
}

/* ---------------- 主入口 ---------------- */

/**
 * 单次调用的默认超时。12 分钟是历史值，但实测：推理模型在 r2300+ 的题上单次能想 11 分钟以上
 * （.probe/probe-dilution.js：跑完的 681–716s，被这堵墙中止的 720,009/720,010/720,020ms），
 * 所以它必须可调 —— 消融工作台（ablation/serve.js 的"单次超时"）就是靠它拆掉这堵墙的。
 * 应用本体不调用 setDefaultCallTimeoutMs，行为与从前完全一致。
 */
let defaultCallTimeoutMs = 12 * 60 * 1000;

function setDefaultCallTimeoutMs(ms) {
  const n = Number(ms);
  if (Number.isFinite(n) && n > 0) defaultCallTimeoutMs = Math.round(n);
  return defaultCallTimeoutMs;
}

function timeoutMsOf(o) { return (o && o.callTimeoutMs) || defaultCallTimeoutMs; }

function timeoutNote(ms) { return Math.round(ms / 60000) + ' 分钟'; }

/**
 * 传输层抖动（网断了）**不是**能力证据 —— 它是环境的错，不是模型的错。
 *
 * 实证（2026-10-06，消融工作台的 3500 分题 2268F）：L0 报 `terminated`（10.8s、0 token、0 成本）、
 * L0C 报 `fetch failed`（10.4s、同上）—— 两条记录都**一个字都没收到**，却被记成"这一档没做出来"，
 * 于是表面结论变成"L0/L1 都不会、coach 会"。同一天这台机器连 GitHub 都推不上去。
 * 结论：一次网络抖动不能变成一条"能力数据点"，必须退避重试；重试不了也要如实标成"没跑完"。
 */
const TRANSPORT_ERR = /fetch failed|terminated|econnreset|econnrefused|etimedout|enotfound|eai_again|epipe|socket hang up|other side closed|und_err|network ?error|连接中断|连接被/;
const TRANSPORT_ATTEMPTS = 3;
const TRANSPORT_BACKOFF_MS = 1500;

function errText(e) {
  if (!e) return '未知错误';
  const cause = e.cause && (e.cause.code || e.cause.message);
  return String(e.message || e.name || e) + (cause ? '（' + cause + '）' : '');
}

function isTransportError(e) {
  if (!e) return false;
  const s = [e.name, e.message, e.cause && e.cause.code, e.cause && e.cause.message]
    .filter(Boolean).join(' ').toLowerCase();
  return TRANSPORT_ERR.test(s);
}

function unsupportedField(body, detail) {
  if (body.stream_options && /stream_options|include_usage/i.test(detail)) return 'stream_options';
  if (body.reasoning_effort && /reasoning_effort|reasoning effort/i.test(detail)) return 'reasoning_effort';
  if (body.tool_choice && body.tool_choice !== 'auto' && /tool_choice|tool choice/i.test(detail)) return 'tool_choice';
  if (body.max_tokens && /max_?tokens|max_completion_tokens|too large|exceed/i.test(detail)) return 'max_tokens';
  if (body.tools && /tool|function|unsupported|not supported|invalid.*param/i.test(detail)) return 'tools';
  return '';
}

/**
 * 调用模型一次，返回归一化后的助手消息。
 *
 * 自愈能力（实测必需）：
 *  - 上游不认 `max_tokens` / `stream_options` / `tools` → 去掉该字段重试一次；
 *  - 传输层抖动（`fetch failed` / `terminated` / 连接被掐）→ 退避重试最多 3 次，一个字都没收到时
 *    连"流式读取中断"也重试（一次网络抖动不能记成"模型没做出来"：2268F 的 L0/L0C 就是这么进消融数据的）。
 *
 * @param {object} o - provider / model / messages / system / tools / maxTokens / stream / signal /
 *                     onDelta / onReasoning / onUsage / onToolCall / onMeta / callTimeoutMs /
 *                     onModelEvent / modelRecovery
 * @returns {Promise<{content:string, reasoning:string, toolCalls:{id,name,args}[], finishReason:string, usage:object|null, degraded:string[]}>}
 */
async function callModel(o) {
  const req = buildRequest(o);
  const body = req.body;
  const degraded = [];
  const ctrl = new AbortController();
  let timedOut = false;
  let outboundAttempts = 0;
  const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMsOf(o));
  const onOuterAbort = () => ctrl.abort();
  if (o.signal) {
    if (o.signal.aborted) onOuterAbort();
    else o.signal.addEventListener('abort', onOuterAbort, { once: true });
  }

  const throwIfCancelled = () => {
    if (o.signal?.aborted) throw new Error('已取消');
  };
  const timeoutError = (reading = false) => new Error('单次模型调用超时（已到 ' + timeoutNote(timeoutMsOf(o))
    + (reading ? '，中止 —— 这不是答错，是没跑完）' : '，中止）'));
  const isTimeout = (error) => timedOut || error?.name === 'AbortError' || error?.name === 'TimeoutError';
  const failAttempt = (error, category) => {
    emitModelEvent(o.onModelEvent, { type: 'failure', category });
    return tagModelFailure(error, category);
  };
  const waitForRetry = async (delay) => {
    try {
      await sleep(delay, undefined, { signal: ctrl.signal });
    } catch (error) {
      throwIfCancelled();
      if (isTimeout(error)) throw tagModelFailure(timeoutError(), 'timeout');
      throw error;
    }
  };

  /** 传输层失败 → 退避重试（HTTP 层的错误照旧走下面的"可选字段降级"逻辑） */
  const fetchOrRetry = async (label) => {
    let backoff = TRANSPORT_BACKOFF_MS;
    for (let attempt = 1; ; attempt++) {
      throwIfCancelled();
      if (timedOut) throw tagModelFailure(timeoutError(), 'timeout');
      const payload = JSON.stringify(body);
      const retry = outboundAttempts++ > 0;
      emitModelEvent(o.onModelEvent, { type: 'attempt', retry, recovery: !retry && o.modelRecovery === true });
      try {
        return await fetch(req.url, {
          method: 'POST', headers: req.headers, body: payload, signal: ctrl.signal
        });
      } catch (e) {
        throwIfCancelled();
        if (isTimeout(e)) throw failAttempt(timeoutError(), 'timeout');
        const transport = isTransportError(e);
        const failure = failAttempt(e, transport ? 'network' : 'internal');
        if (!transport || attempt >= TRANSPORT_ATTEMPTS) throw failure;
        if (!degraded.includes('transport-retry')) degraded.push('transport-retry');
        console.log('[llm] ' + label + '传输层失败（' + errText(e) + '）：' + backoff + 'ms 后重试，第 '
          + attempt + '/' + (TRANSPORT_ATTEMPTS - 1) + ' 次重试');
        if (o.onMeta) o.onMeta({ transportRetry: attempt, error: errText(e) });
        await waitForRetry(backoff);
        backoff = Math.min(backoff * 3, 10000);
      }
    }
  };

  const checkHttpResponse = async (res, allowDowngrade = false) => {
    if (res.ok) return true;
    const detail = await errorText(res);
    throwIfCancelled();
    if (timedOut) throw failAttempt(timeoutError(), 'timeout');
    const field = allowDowngrade && (res.status === 400 || res.status === 422) ? unsupportedField(body, detail) : '';
    const error = new Error(detail || ('上游返回 HTTP ' + res.status));
    error.status = res.status;
    error.detail = detail;
    failAttempt(error, field ? 'unsupported_options' : modelHttpFailureCategory(res.status));
    if (!field) throw error;
    if (field !== 'stream_options') degraded.push(field);
    if (field === 'tools') {
      error.toolsUnsupported = true; // 整套工具协议回退由上层处理。
      throw error;
    }
    delete body[field];
    return false;
  };

  const acc = emptyMessage();
  let usage = null;
  let sawToolDelta = false;
  const readOnce = async (res) => {
    await pumpResponse(res, (ev) => {
      if (ev.type === 'delta') {
        acc.content += ev.text;
        if (o.onDelta) o.onDelta(ev.text);
      } else if (ev.type === 'reasoningDelta') {
        acc.reasoning += ev.text;
        if (o.onReasoning) o.onReasoning(ev.text);
      } else if (ev.type === 'usage') {
        usage = Object.assign(usage || {}, ev);
        if (o.onUsage) o.onUsage(ev);
      } else if (ev.type === 'toolCallDelta') {
        sawToolDelta = true;
        accumulateToolCalls(acc.toolCalls, ev.deltas);
      } else if (ev.type === 'toolCall') {
        acc.toolCalls.push({ id: ev.call.id, name: ev.call.name, args: ev.call.args || '{}' });
        if (o.onToolCall) o.onToolCall(ev.call);
      } else if (ev.type === 'finish') {
        // 只认**第一个**有内容的结束原因：有的服务商先给 finish_reason，末尾再来一个空 reason 的收尾事件
        if (ev.reason || !acc.finishReason) acc.finishReason = String(ev.reason || '');
      }
    });
  };

  const resetAcc = () => {
    acc.content = ''; acc.reasoning = ''; acc.toolCalls = []; acc.finishReason = '';
    usage = null; sawToolDelta = false;
  };

  try {
    let res = await fetchOrRetry('');
    if (!(await checkHttpResponse(res, true))) {
      res = await fetchOrRetry('降级重试：');
      await checkHttpResponse(res);
    }
    for (let streamRetry = 0; ; streamRetry++) {
      try {
        await readOnce(res);
        break;
      } catch (e) {
        throwIfCancelled();
        if (isTimeout(e)) throw failAttempt(timeoutError(true), 'timeout');
        const category = getModelFailureCategory(e, isTransportError(e) ? 'network' : 'invalid_response');
        const failure = failAttempt(e, category);
        if (category !== 'network') throw failure;
        const nothing = !acc.content && !acc.reasoning && !acc.toolCalls.length;
        // 一个字都没收到 = 这次连接根本没跑起来，重试不会重复计费（没有任何 token 产出）
        if (nothing && streamRetry < TRANSPORT_ATTEMPTS - 1) {
          const backoff = TRANSPORT_BACKOFF_MS * Math.pow(3, streamRetry);
          if (!degraded.includes('transport-retry')) degraded.push('transport-retry');
          console.log('[llm] 流式读取被传输层掐断（' + errText(e) + '），一个字都没收到：' + backoff
            + 'ms 后重试，第 ' + (streamRetry + 1) + '/' + (TRANSPORT_ATTEMPTS - 1) + ' 次重试');
          if (o.onMeta) o.onMeta({ transportRetry: streamRetry + 1, error: errText(e), phase: 'stream' });
          await waitForRetry(backoff);
          res = await fetchOrRetry('流中断后重试：');
          await checkHttpResponse(res);
          resetAcc();
          continue;
        }
        // 已经吐了内容的不重试（重试 = 重复计费），但必须如实标成"没跑完"，不是"答错"
        throw tagModelFailure(new Error('传输层中断（' + errText(e) + '）：这一轮没跑到头'
          + (nothing ? '（一个字都没收到）' : '（已收到的内容不完整）') + ' —— 这不是答错，是没跑完'), category);
      }
    }
    // 正文为空且被长度上限截断 —— **不再**去掉 max_tokens 重发一次。
    // 实测（2026-10-06，2268C/D 这类 2600 分题）：去掉上限 = 把输出预算从 32,768 抬到服务商默认的
    // 65,536，而病根恰恰是"思考把预算吃光、正文一个字都没出"→ 重发只是把同一笔钱再烧一遍，
    // 而且这一层看不见问法，没法换话来救。实测这一条重发烧掉 851,970 输出 token（≈¥6.9）。
    // 上限留在原地：真正的空回复重试在 lib/harness.js:957-1005（换"只要代码"的极简问法 + 带上限重发）。
    if (!String(acc.content || '').trim() && !acc.toolCalls.length && body.max_tokens && /length|max_tokens/i.test(acc.finishReason)) {
      degraded.push('empty-truncated');
      if (o.onMeta) o.onMeta({ capRetrySkipped: true });
    }
    // reasoningTail：上层（lib/harness.js 的"落码抢救"）要把**上一轮的思考**当输入喂回去，
    // 所以这里把思考尾巴交出去。只留尾巴是有意的：整段思考动辄十万字符，喂回去只会把输入也烧掉。
    if (o.onMeta) o.onMeta({ finishReason: acc.finishReason, usage, toolStream: sawToolDelta,
      reasoningTail: String(acc.reasoning || '').slice(-4000) });
    return {
      content: acc.content,
      reasoning: acc.reasoning,
      toolCalls: acc.toolCalls.filter((t) => t.name),
      finishReason: acc.finishReason,
      usage,
      degraded
    };
  } finally {
    clearTimeout(timer);
    if (o.signal) o.signal.removeEventListener('abort', onOuterAbort);
  }
}

module.exports = {
  callModel,
  setDefaultCallTimeoutMs,
  buildRequest,
  pumpResponse,
  errorText,
  toAnthropicMessages,
  accumulateToolCalls,
  readToolCalls,
  joinUrl
};
