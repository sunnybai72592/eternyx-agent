import http from 'node:http';
import { parseToolCall, validateTurn } from './model-protocol.mjs';

// An OpenAI-compatible chat-completions transport.
//
// The point of this module is portability, not the cloud. The same agent loop
// that runs against the local Ollama server runs unchanged against any
// server that speaks this shape: vLLM, LM Studio, llama.cpp's server, or a
// hosted API if an operator ever registers one deliberately.
//
// The safety posture is identical to the local transport and deliberately
// stricter than a typical client: the host must be an explicit IPv4 loopback
// address, there are no redirects, no proxy environment is consulted, the
// response is byte-bounded, and the request carries no credential by
// default. A transport that needs credentials is a different, separately
// audited component.
const MAX_BYTES = 1048576;
const deny = code => { throw new Error(code); };

const LOOPBACK = /^(127\.\d{1,3}\.\d{1,3}\.\d{1,3})$/;

export function createOpenAICompatibleTransport({
  enabled = false,
  model,
  host = '127.0.0.1',
  port = 8080,
  path = '/v1/chat/completions',
  timeoutMs = 120000,
  apiKey = null
} = {}) {
  if (enabled !== true) deny('MODEL_TRANSPORT_DISABLED');
  if (typeof model !== 'string' || model.length === 0 || model.length > 128 || !model.isWellFormed()) deny('INVALID_MODEL');
  if (typeof host !== 'string' || !LOOPBACK.test(host)) deny('INVALID_HOST');
  if (!Number.isInteger(port) || port < 1 || port > 65535) deny('INVALID_PORT');
  if (typeof path !== 'string' || !path.startsWith('/v1/') || path.length > 200 || /[^a-zA-Z0-9/_-]/.test(path)) deny('INVALID_PATH');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000) deny('INVALID_TIMEOUT');
  if (apiKey !== null && (typeof apiKey !== 'string' || apiKey.length === 0 || apiKey.length > 4096)) deny('INVALID_API_KEY');

  function toWire(messages) {
    return messages.map(m => {
      if (m.role === 'tool') return { role: 'tool', content: m.content, tool_call_id: m.toolCallId };
      if(m.role==='assistant'&&m.toolCalls) return {role:'assistant',content:m.content,tool_calls:m.toolCalls.map(c=>({id:c.id,type:'function',function:{name:c.name,arguments:JSON.stringify(c.arguments)}}))};
      return { role: m.role, content: m.content };
    });
  }

  return Object.freeze({
    id: 'openai-compatible',
    async complete(request) {
      const body = {
        model,
        messages: [{ role: 'system', content: request.system }, ...toWire(request.messages)],
        max_tokens: request.maxTokens,
        temperature: 0,
        stream: false
      };
      if (request.tools.length > 0) {
        body.tools = request.tools.map(t => ({
          type: 'function',
          function: { name: t.name, description: t.description, parameters: t.parameters }
        }));
        // Ask the model to call a tool rather than guess. `tool_choice` is
        // 'auto' so the model may also answer in text when it has enough.
        body.tool_choice = 'auto';
      }
      const payload = JSON.stringify(body);
      const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload, 'utf8') };
      if (apiKey !== null) headers.Authorization = `Bearer ${apiKey}`;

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
          hostname: host,
          port,
          path,
          method: 'POST',
          agent: false,
          headers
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
            if(parsed?.error || !Array.isArray(parsed?.choices) || parsed.choices.length!==1) { finish('INVALID_MODEL_RESPONSE'); return; }
            const choice = parsed.choices[0];
            if(!choice || typeof choice!=='object' || Array.isArray(choice)) { finish('INVALID_MODEL_RESPONSE'); return; }
            if(choice.finish_reason!==undefined && !['stop','tool_calls'].includes(choice.finish_reason)) { finish('INVALID_MODEL_RESPONSE'); return; }
            const message = choice?.message;
            if (!message || message.role !== 'assistant') { finish('INVALID_MODEL_RESPONSE'); return; }
            const content = message.content;
            if (content !== null && content !== undefined && typeof content !== 'string') { finish('INVALID_MODEL_RESPONSE'); return; }
            const rawCalls = message.tool_calls;
            const calls = [];
            if (rawCalls !== undefined) {
              if (!Array.isArray(rawCalls)) { finish('INVALID_MODEL_RESPONSE'); return; }
              for (const c of rawCalls) {
                if (!c || typeof c !== 'object' || !c.function || typeof c.function.name !== 'string') { finish('INVALID_MODEL_RESPONSE'); return; }
                calls.push({
                  id: c.id,
                  name: c.function.name,
                  // The OpenAI shape carries arguments as a JSON string.
                  arguments: c.function.arguments
                });
              }
            }
            try {
              const turn = { text: content ? content : null, toolCalls: calls.map(parseToolCall) };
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
