import http from 'node:http';
import { parseToolCall, validateTurn } from './model-protocol.mjs';

// A loopback-only Ollama transport that speaks the neutral model protocol.
//
// This is deliberately a separate module from src/ollama.mjs. The existing
// adapter is a planner adapter: it asks for JSON and explicitly REJECTS any
// response containing tool calls, because a planner is only allowed to
// propose. This transport asks for tool calls and returns them. Keeping them
// apart means the planner path cannot silently gain the ability to execute.
//
// Two details of the Ollama wire format matter for correctness:
//  - `format:'json'` and `tools` are mutually exclusive in effect. When
//    `format:'json'` is set, Ollama returns the tool call as JSON text inside
//    the message content instead of in a native `tool_calls` array. A tool
//    calling transport must therefore omit `format` whenever tools are
//    offered.
//  - A native tool call carries `arguments` as an object, while the
//    OpenAI-compatible shape carries it as a JSON string. The neutral parser
//    accepts both and normalizes to an object.
//
// Security posture matches the existing adapter: an explicitly enabled
// trusted offline server on IPv4 loopback, no redirects, no proxies, no model
// downloads, bounded response size, and a model name that cannot denote a
// cloud or remote model.
const MAX_BYTES = 1048576;
const deny = code => { throw new Error(code); };

export function createOllamaTransport({ enabled = false, model, port = 11434, timeoutMs = 120000 } = {}) {
  if (enabled !== true) deny('LOCAL_MODEL_DISABLED');
  if (typeof model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}:[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/.test(model) || /cloud|remote/i.test(model)) deny('INVALID_LOCAL_MODEL');
  if (!Number.isInteger(port) || port < 1 || port > 65535) deny('INVALID_PORT');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000) deny('INVALID_TIMEOUT');

  function toWire(messages) {
    const out = [];
    for (const m of messages) {
      if (m.role === 'tool') {
        out.push({ role: 'tool', content: m.content, tool_name: m.name });
        continue;
      }
      if(m.role==='assistant'&&m.toolCalls) {
        out.push({role:'assistant',content:m.content??'',tool_calls:m.toolCalls.map(c=>({function:{name:c.name,arguments:c.arguments}}))});
        continue;
      }
      out.push({ role: m.role, content: m.content });
    }
    return out;
  }

  function toTools(tools) {
    if (!tools || tools.length === 0) return undefined;
    return tools.map(t => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.parameters }
    }));
  }

  return Object.freeze({
    id: 'ollama-local',
    async complete(request) {
      const body = {
        model,
        stream: false,
        messages: [{ role: 'system', content: request.system }, ...toWire(request.messages)],
        options: { temperature: 0, num_predict: request.maxTokens, num_ctx: 8192 },
        keep_alive: 0
      };
      const tools = toTools(request.tools);
      // Tools and `format` must not be combined: Ollama drops native tool
      // calls when a JSON format is requested.
      if (tools) body.tools = tools;
      else body.format = 'json';

      const payload = JSON.stringify(body);
      return new Promise((resolve, reject) => {
        let timer, req, settled = false;
        function finish(error, value) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (error) { req?.destroy(); reject(new Error(error)); }
          else resolve(value);
        }
        req = http.request({
          hostname: '127.0.0.1',
          port,
          path: '/api/chat',
          method: 'POST',
          agent: false,
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload, 'utf8') }
        }, res => {
          if (res.statusCode !== 200) { finish('MODEL_HTTP_ERROR'); return; }
          let bytes = 0;
          const parts = [];
          res.on('data', chunk => {
            bytes += chunk.length;
            if (bytes > MAX_BYTES) { finish('MODEL_RESPONSE_TOO_LARGE'); return; }
            parts.push(chunk);
          });
          res.on('error', () => finish('MODEL_CONNECTION_ERROR'));
          res.on('aborted', () => finish('MODEL_CONNECTION_ERROR'));
          res.on('end', () => {
            if (settled) return;
            let parsed;
            try {
              parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)));
            } catch { finish('INVALID_MODEL_RESPONSE'); return; }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.done !== true || parsed.error || parsed.done_reason === 'length' ||
                parsed.model !== model || parsed.message?.role !== 'assistant') {
              finish('INVALID_MODEL_RESPONSE');
              return;
            }
            const content = parsed.message.content;
            if (typeof content !== 'string') { finish('INVALID_MODEL_RESPONSE'); return; }
            const rawCalls = parsed.message.tool_calls;
            const calls = [];
            if (rawCalls !== undefined) {
              if (!Array.isArray(rawCalls)) { finish('INVALID_MODEL_RESPONSE'); return; }
              for (const c of rawCalls) {
                if (!c || typeof c !== 'object') { finish('INVALID_MODEL_RESPONSE'); return; }
                const fn = c.function;
                if (!fn || typeof fn.name !== 'string') { finish('INVALID_MODEL_RESPONSE'); return; }
                // Ollama's native arguments are already an object.
                calls.push({ id: typeof c.id === 'string' && c.id ? c.id : `local_${request.messages.length}_${calls.length}`, name: fn.name, arguments: fn.arguments });
              }
            }
            try {
              const turn = { text: content === '' ? null : content, toolCalls: calls.map(parseToolCall) };
              validateTurn(turn);
              finish(null, turn);
            } catch { finish('INVALID_MODEL_RESPONSE'); }
          });
        });
        req.on('error', () => finish('MODEL_CONNECTION_ERROR'));
        timer = setTimeout(() => finish('MODEL_TIMEOUT'), timeoutMs);
        req.end(payload);
      });
    }
  });
}
