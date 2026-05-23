#!/usr/bin/env node
// DeepSeek Bridge — Production Proxy Server
// 支持 DeepSeek / OpenAI / Anthropic 多供应商
// WebSocket + HTTP Responses API → Chat Completions API 翻译

import http from 'http';
import https from 'https';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.join(__dirname, '..', 'config.json');
const PID_FILE = path.join(__dirname, '..', '.bridge.pid');
const LOG_FILE = path.join(__dirname, '..', 'bridge.log');

// ========== 配置加载 ==========
function loadConfig() {
  const defaults = {
    port: 8765,
    host: '127.0.0.1',
    providers: {
      deepseek: {
        name: 'DeepSeek V4 Pro',
        host: 'api.deepseek.com',
        path: '/v1/chat/completions',
        model: 'deepseek-v4-pro',
        apiKey: process.env.DEEPSEEK_API_KEY || '',
        thinking: true,
        color: '#4F46E5',
      },
      openai: {
        name: 'OpenAI GPT',
        host: 'api.openai.com',
        path: '/v1/chat/completions',
        model: 'gpt-4o',
        apiKey: process.env.OPENAI_API_KEY || '',
        thinking: false,
        color: '#10A37F',
      },
    },
    modelMap: {
      'gpt-5.5': 'deepseek',
      'gpt-5.1': 'deepseek',
      'gpt-5': 'deepseek',
      'gpt-4o': 'openai',
    },
    stats: { requests: 0, tokensIn: 0, tokensOut: 0, startTime: Date.now() },
  };

  try {
    const user = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    return { ...defaults, ...user, providers: { ...defaults.providers, ...user.providers } };
  } catch {
    return defaults;
  }
}

const config = loadConfig();

// ========== WebSocket 工具 ==========
function acceptKey(key) {
  return crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
}

function wsFrame(payload) {
  const buf = Buffer.from(payload, 'utf8');
  const len = buf.length;
  if (len < 126) return Buffer.concat([Buffer.from([0x81, len]), buf]);
  if (len < 65536) return Buffer.concat([Buffer.from([0x81, 126, (len >> 8) & 0xff, len & 0xff]), buf]);
  const b = Buffer.alloc(10);
  b[0] = 0x81; b[1] = 127;
  b.writeBigUInt64BE(BigInt(len), 2);
  return Buffer.concat([b, buf]);
}

function wsPing() { return Buffer.from([0x89, 0x00]); }

function decodeFrame(buffer) {
  if (buffer.length < 2) return null;
  const masked = (buffer[1] & 0x80) !== 0;
  let len = buffer[1] & 0x7f, offset = 2;
  if (len === 126) { if (buffer.length < 4) return null; len = buffer.readUInt16BE(2); offset = 4; }
  else if (len === 127) { if (buffer.length < 10) return null; len = Number(buffer.readBigUInt64BE(2)); offset = 10; }
  const maskOff = offset; offset += masked ? 4 : 0;
  if (buffer.length < offset + len) return null;
  const payload = buffer.slice(offset, offset + len);
  if (masked) { const m = buffer.slice(maskOff, maskOff + 4); for (let i = 0; i < payload.length; i++) payload[i] ^= m[i % 4]; }
  return { payload: payload.toString('utf8'), consumed: offset + len };
}

// ========== API 调用 ==========
function callProvider(provider, body) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: provider.host, port: 443, path: provider.path, method: 'POST',
      headers: {
        'Authorization': `Bearer ${provider.apiKey}`,
        'Content-Type': 'application/json', 'Accept': 'text/event-stream',
      },
    }, res => resolve(res));
    req.on('error', reject);
    req.write(JSON.stringify(body));
    req.end();
  });
}

// ========== 翻译逻辑 ==========
function convertMessages(inputList) {
  return inputList.map(item => {
    if (item.role === 'developer') return { role: 'system', content: item.content };
    if (Array.isArray(item.content)) {
      return { role: item.role, content: item.content.map(p => p.type === 'input_text' ? p.text : `[${p.type}]`).join('\n') };
    }
    return { role: item.role, content: item.content || '' };
  });
}

function buildRequest(parsed, provider) {
  const model = parsed.model || provider.model;
  const isStream = parsed.stream !== false;
  const body = {
    model,
    messages: convertMessages(parsed.input || []),
    stream: isStream,
  };
  if (parsed.tools?.length) body.tools = parsed.tools.filter(t => t.type === 'function').map(t => ({
    type: 'function', function: { name: t.name, description: t.description || '', parameters: t.parameters || {} },
  }));
  if (provider.thinking) body.chat_template_kwargs = { thinking: true };
  if (parsed.max_output_tokens) body.max_tokens = parsed.max_output_tokens;
  if (parsed.temperature != null) body.temperature = parsed.temperature;
  return { model, isStream, body };
}

async function* streamTranslate(response, requestId) {
  let buf = '', content = '', reasoning = '', msgStarted = false;

  for await (const chunk of response) {
    buf += chunk.toString();
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      const data = line.slice(6).trim();
      if (data === '[DONE]') {
        if (msgStarted) {
          yield JSON.stringify({ type: 'response.content_part.done', item_id: `msg-${requestId}-0`, part: { type: 'output_text', text: content } });
          yield JSON.stringify({ type: 'response.output_item.done', item: { id: `msg-${requestId}-0`, type: 'message', status: 'completed' } });
        }
        yield JSON.stringify({ type: 'response.completed', response: { id: `resp-${requestId}`, object: 'response', status: 'completed' } });
        return;
      }
      try {
        const delta = JSON.parse(data).choices?.[0]?.delta;
        if (!delta) continue;
        if (delta.reasoning_content) { reasoning += delta.reasoning_content; continue; }
        if (delta.content) {
          if (!msgStarted) {
            msgStarted = true;
            yield JSON.stringify({ type: 'response.output_item.added', item: { id: `msg-${requestId}-0`, type: 'message', role: 'assistant', status: 'in_progress' } });
            yield JSON.stringify({ type: 'response.content_part.added', item_id: `msg-${requestId}-0`, part: { type: 'output_text', text: '' } });
          }
          content += delta.content;
          yield JSON.stringify({ type: 'response.output_text.delta', item_id: `msg-${requestId}-0`, delta: delta.content });
        }
      } catch {}
    }
  }
}

function log(m) {
  const ts = new Date().toISOString().slice(11, 19);
  const line = `[${ts}] ${m}`;
  console.log(line);
  fs.appendFileSync(LOG_FILE, line + '\n');
}

// ========== HTTP Server ==========
const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  // 管理 API
  if (req.url === '/admin/status') {
    const status = {
      uptime: Math.floor((Date.now() - config.stats.startTime) / 1000),
      ...config.stats,
      providers: Object.keys(config.providers),
      proxyPort: config.port,
    };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(status));
  }

  if (req.url === '/admin/config' && req.method === 'POST') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      try {
        const updates = JSON.parse(body);
        if (updates.providers) Object.assign(config.providers, updates.providers);
        if (updates.modelMap) Object.assign(config.modelMap, updates.modelMap);
        if (updates.port) config.port = updates.port;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } catch (e) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // 健康检查
  if (req.url === '/health' || req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ status: 'ok', version: '1.0.0' }));
  }

  // 管理面板静态文件
  if (req.url === '/admin' || req.url === '/admin/') {
    try {
      const html = fs.readFileSync(path.join(__dirname, '..', 'web-admin', 'index.html'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end(html);
    } catch { res.writeHead(404); return res.end('Admin panel not found'); }
  }

  // HTTP POST /v1/responses
  if (req.url === '/v1/responses' && req.method === 'POST') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', async () => {
      try {
        const parsed = JSON.parse(body);
        const providerName = config.modelMap[parsed.model] || 'deepseek';
        const provider = config.providers[providerName];
        if (!provider?.apiKey) throw new Error(`Provider ${providerName} not configured`);

        const requestId = crypto.randomUUID().slice(0, 8);
        const { model, isStream, body: dsBody } = buildRequest(parsed, provider);
        config.stats.requests++;

        log(`HTTP → ${provider.name} (${model}) stream=${isStream}`);

        const dsRes = await callProvider(provider, dsBody);
        if (isStream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
          for await (const evt of streamTranslate(dsRes, requestId)) res.write(`data: ${evt}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
        } else {
          let b = '';
          for await (const c of dsRes) b += c.toString();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(b);
        }
      } catch (err) {
        log(`ERROR: ${err.message}`);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: err.message } }));
      }
    });
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

// WebSocket
server.on('upgrade', (req, socket, head) => {
  if (req.url !== '/v1/responses') { socket.destroy(); return; }
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }

  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`);
  let wsBuf = Buffer.alloc(0);

  socket.on('data', async (data) => {
    wsBuf = Buffer.concat([wsBuf, data]);
    while (true) {
      const result = decodeFrame(wsBuf);
      if (!result) break;
      wsBuf = wsBuf.slice(result.consumed);
      if (result.payload === 'ping') { socket.write(wsFrame('pong')); continue; }

      try {
        const parsed = JSON.parse(result.payload);
        const providerName = config.modelMap[parsed.model] || 'deepseek';
        const provider = config.providers[providerName];
        if (!provider?.apiKey) { socket.write(wsFrame(JSON.stringify({ type: 'error', error: { message: `Provider ${providerName} not configured` } }))); continue; }

        const requestId = crypto.randomUUID().slice(0, 8);
        const { model, isStream, body: dsBody } = buildRequest(parsed, provider);
        config.stats.requests++;

        log(`WS → ${provider.name} (${model}) stream=${isStream}`);

        const dsRes = await callProvider(provider, dsBody);

        if (isStream) {
          socket.write(wsFrame(JSON.stringify({ type: 'response.created', response: { id: `resp-${requestId}`, object: 'response', status: 'in_progress', output: [] } })));
          socket.write(wsFrame(JSON.stringify({ type: 'response.output_item.added', item: { id: `msg-${requestId}-0`, type: 'message', role: 'assistant', status: 'in_progress' } })));
          socket.write(wsFrame(JSON.stringify({ type: 'response.content_part.added', item_id: `msg-${requestId}-0`, part: { type: 'output_text', text: '' } })));

          const pingTimer = setInterval(() => { try { socket.write(wsPing()); } catch {} }, 5000);
          for await (const evt of streamTranslate(dsRes, requestId)) socket.write(wsFrame(evt));
          clearInterval(pingTimer);
        }
      } catch (err) {
        log(`WS ERROR: ${err.message}`);
        socket.write(wsFrame(JSON.stringify({ type: 'error', error: { message: err.message } })));
      }
    }
  });

  socket.on('close', () => {});
  socket.on('error', () => {});
});

// 启动
const PORT = config.port;
server.listen(PORT, config.host, () => {
  fs.writeFileSync(PID_FILE, String(process.pid));
  log(`DeepSeek Bridge v1.0 → http://${config.host}:${PORT}`);
  log(`Providers: ${Object.keys(config.providers).join(', ')}`);
  log(`Admin: http://${config.host}:${PORT}/admin`);
});

process.on('SIGTERM', () => { try { fs.unlinkSync(PID_FILE); } catch {} process.exit(0); });
process.on('SIGINT', () => { try { fs.unlinkSync(PID_FILE); } catch {} process.exit(0); });
