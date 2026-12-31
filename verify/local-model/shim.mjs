// Tiny OpenAI-compatible shim in front of a REAL local LLM
// (transformers.js, CPU, quantized). Verification harness only —
// the main app stays zero-dependency and talks to this exactly the
// way it would talk to OpenAI/Groq/Ollama: POST /v1/chat/completions.
import http from 'node:http';
import { pipeline, TextStreamer, env } from '@huggingface/transformers';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
env.cacheDir = path.join(here, '..', '.cache'); // gitignored model cache

export const MODEL_ID = process.env.VERIFY_MODEL || 'onnx-community/Qwen2.5-0.5B-Instruct';
export const DTYPE = process.env.VERIFY_DTYPE || 'q4';

export async function loadModel() {
  const t0 = Date.now();
  const generator = await pipeline('text-generation', MODEL_ID, { dtype: DTYPE });
  return { generator, loadMs: Date.now() - t0 };
}

export function startShim(generator) {
  let queue = Promise.resolve(); // serialize: one CPU pipeline
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'not found' }));
    }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      queue = queue.then(async () => {
        try {
          const parsed = JSON.parse(body);
          const messages = parsed.messages || [];
          const maxNew = Math.min(parsed.max_tokens || 48, 128);
          const promptTokens = generator.tokenizer.apply_chat_template(messages, { tokenize: true, add_generation_prompt: true }).length;
          if (parsed.stream) {
            res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
            let firstAt = null; const t0 = Date.now(); let text = '';
            const streamer = new TextStreamer(generator.tokenizer, {
              skip_prompt: true, skip_special_tokens: true,
              callback_function: (chunk) => {
                if (firstAt === null) firstAt = Date.now() - t0;
                text += chunk;
                res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: chunk } }] })}\n\n`);
              },
            });
            await generator(messages, { max_new_tokens: maxNew, do_sample: false, streamer });
            const totalMs = Date.now() - t0;
            const outTokens = generator.tokenizer.encode(text).length;
            res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: promptTokens, completion_tokens: outTokens }, _timing: { ttftMs: firstAt, totalMs } })}\n\n`);
            res.write('data: [DONE]\n\n');
            return res.end();
          }
          const t0 = Date.now();
          const out = await generator(messages, { max_new_tokens: maxNew, do_sample: false });
          const content = out[0].generated_text.at(-1).content.trim();
          const outTokens = generator.tokenizer.encode(content).length;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            id: 'chatcmpl-local', object: 'chat.completion', model: MODEL_ID,
            choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
            usage: { prompt_tokens: promptTokens, completion_tokens: outTokens, total_tokens: promptTokens + outTokens },
            _timing: { totalMs: Date.now() - t0 },
          }));
        } catch (err) {
          if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: String(err && err.message || err) }));
        }
      });
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}
