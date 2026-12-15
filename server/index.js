require('dotenv').config();
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const express = require('express');
const { Server } = require('socket.io');
const QRCode = require('qrcode');
const { Client, LocalAuth } = require('whatsapp-web.js');

const store = require('./store');
const agent = require('./agent');

const PORT = process.env.PORT || 3001;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN;
const ORIGIN = process.env.ALLOWED_ORIGIN || '*'; // ex.: https://seu-painel.vercel.app

// ADMIN_TOKEN é opcional. Sem ele o painel fica aberto para quem tiver o link.
if (!ADMIN_TOKEN) console.warn('[aviso] ADMIN_TOKEN não definido: o painel está SEM proteção.');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: ORIGIN === '*' ? true : ORIGIN.split(',') } });

app.get('/', (_req, res) => res.json({ ok: true, service: 'whatsapp-agent' }));
app.get('/health', (_req, res) => res.json({ ok: true }));

// ---------- estado ----------
let config = store.load();
let state = { status: 'stopped', qr: null, number: null }; // stopped | starting | qr | authenticated | ready
let waClient = null;

const logs = [];
function log(kind, text) {
  const entry = { t: Date.now(), kind, text };
  logs.push(entry);
  if (logs.length > 200) logs.shift();
  io.to('admins').emit('log', entry);
  console.log(`[${kind}] ${text}`);
}
function setState(patch) {
  state = { ...state, ...patch };
  io.to('admins').emit('status', state);
}

// ---------- WhatsApp ----------
let runId = 0; // muda a cada parada, cancelando tentativas automáticas pendentes
let starting = false;

async function startWhatsApp(attempt = 1, myRun = runId) {
  if (myRun !== runId) return; // foi parado enquanto esperava
  if (waClient || (starting && attempt === 1)) return;
  starting = true;
  setState({ status: 'starting', qr: null });
  const client = new Client({
    authTimeoutMs: 120000, // WhatsApp Web pode demorar a carregar (padrão era 30s)
    authStrategy: new LocalAuth({ dataPath: path.join(store.DATA_DIR, 'wwebjs_auth') }),
    puppeteer: {
      headless: true,
      executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
    },
  });
  waClient = client;

  client.on('qr', async (qr) => {
    setState({ status: 'qr', qr: await QRCode.toDataURL(qr, { width: 320, margin: 1 }) });
    log('sistema', 'QR Code gerado. Escaneie com o WhatsApp.');
  });
  client.on('authenticated', () => {
    setState({ status: 'authenticated', qr: null });
    log('sistema', 'Autenticado.');
  });
  client.on('auth_failure', (m) => log('erro', `Falha de autenticação: ${m}`));
  client.on('ready', () => {
    starting = false;
    setState({ status: 'ready', qr: null, number: client.info?.wid?.user || null });
    log('sistema', `WhatsApp conectado (${client.info?.wid?.user}).`);
  });
  client.on('disconnected', (reason) => {
    log('sistema', `Desconectado: ${reason}`);
    waClient = null;
    setState({ status: 'stopped', qr: null, number: null });
  });
  client.on('message', (msg) => handleMessage(msg).catch((e) => log('erro', e.message)));

  try {
    await client.initialize();
  } catch (e) {
    log('erro', `Falha ao iniciar: ${e.message}`);
    waClient = null;
    try {
      await client.destroy(); // fecha o Chrome para permitir nova tentativa
    } catch {}
    if (attempt < 3 && myRun === runId) {
      log('sistema', `Tentando novamente (${attempt + 1}/3)...`);
      return startWhatsApp(attempt + 1, myRun);
    }
    starting = false;
    setState({ status: 'stopped', qr: null });
  }
}

async function stopWhatsApp({ logout = false } = {}) {
  runId++;
  starting = false;
  const c = waClient;
  if (!c) return setState({ status: 'stopped', qr: null, number: null });
  waClient = null;
  try {
    if (logout) await c.logout();
  } catch {}
  try {
    await c.destroy();
  } catch {}
  setState({ status: 'stopped', qr: null, number: null });
  log('sistema', logout ? 'Sessão encerrada (logout).' : 'WhatsApp parado.');
}

const MAX_PDF_BYTES = 10 * 1024 * 1024; // 10 MB

// Salva currículos em PDF em DATA_DIR/curriculos/<telefone>/<data>_<arquivo>.pdf
async function saveResume(msg, name) {
  const mime = String(msg._data?.mimetype || msg.mimetype || '');
  const isPdf = mime === 'application/pdf' || /\.pdf$/i.test(name);
  if (!isPdf) return { saved: false, reason: 'não é PDF' };
  const media = await msg.downloadMedia();
  if (!media?.data) return { saved: false, reason: 'falha ao baixar' };
  const buf = Buffer.from(media.data, 'base64');
  if (buf.length > MAX_PDF_BYTES) return { saved: false, reason: 'arquivo maior que 10 MB' };
  const phone = msg.from.replace(/\D/g, '') || 'desconhecido';
  const dir = path.join(store.DATA_DIR, 'curriculos', phone);
  fs.mkdirSync(dir, { recursive: true });
  const safe = name.replace(/\.pdf$/i, '').replace(/[^\w\-. ]+/g, '_').slice(0, 80) || 'curriculo';
  const file = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}_${safe}.pdf`);
  fs.writeFileSync(file, buf);
  return { saved: true, file };
}

async function handleMessage(msg) {
  if (msg.fromMe || msg.isStatus || msg.from === 'status@broadcast') return;
  // Texto é processado normalmente. Documento (ex.: currículo em PDF) vira um aviso para o agente.
  // Outras mídias (áudio, imagem, vídeo) são ignoradas.
  let text;
  if (msg.type === 'chat') {
    text = (msg.body || '').trim();
  } else if (msg.type === 'document') {
    const name = String(msg._data?.filename || msg.body || 'arquivo').slice(0, 120);
    let note = '';
    try {
      const r = await saveResume(msg, name);
      if (r.saved) log('sistema', `Currículo salvo: ${r.file}`);
      else {
        log('bloqueio', `${msg.from}: documento não salvo (${r.reason})`);
        note = r.reason === 'não é PDF' ? ' (não é um PDF; peça o currículo em PDF)' : ' (não foi possível receber o arquivo; peça para enviar novamente em PDF de até 10 MB)';
      }
    } catch (e) {
      log('erro', `Falha ao salvar currículo: ${e.message}`);
      note = ' (não foi possível receber o arquivo; peça para enviar novamente)';
    }
    text = `[O cliente enviou um documento: ${name}]${note}`;
  } else {
    return;
  }
  if (!text) return;

  if (!config.enabled) return;
  const contact = msg.from;
  const isGroup = contact.endsWith('@g.us');

  const check = agent.precheck(config, { contact, text, isGroup });
  if (check.action === 'ignore') return log('bloqueio', `${contact}: ignorado (${check.reason})`);
  if (check.action === 'refuse') {
    log('bloqueio', `${contact}: recusado (${check.reason})`);
    return msg.reply(config.refusalMessage);
  }

  log('cliente', `${contact}: ${text}`);
  const chat = await msg.getChat();
  chat.sendStateTyping().catch(() => {});
  try {
    const answer = await agent.reply(config, contact, text);
    if (!answer) return log('bloqueio', `${contact}: agente optou por não responder`);
    await msg.reply(answer);
    log('agente', `${contact}: ${answer}`);
  } catch (e) {
    log('erro', `IA: ${e.message}`);
  } finally {
    chat.clearState().catch(() => {});
  }
}

// ---------- Socket.IO (painel) ----------
function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

io.use((socket, next) => {
  if (!ADMIN_TOKEN) return next();
  const token = socket.handshake.auth?.token;
  if (token && safeEqual(token, ADMIN_TOKEN)) return next();
  next(new Error('unauthorized'));
});

io.on('connection', (socket) => {
  socket.join('admins');
  socket.emit('status', state);
  socket.emit('config', config);
  socket.emit('logs', logs);

  socket.on('wa:start', () => startWhatsApp());
  socket.on('wa:stop', () => stopWhatsApp());
  socket.on('wa:logout', () => stopWhatsApp({ logout: true }));

  socket.on('config:save', (input, ack) => {
    try {
      config = store.save(input || {});
      io.to('admins').emit('config', config);
      log('sistema', 'Configuração salva.');
      ack?.({ ok: true });
    } catch (e) {
      ack?.({ ok: false, error: e.message });
    }
  });

  // Testar o agente pelo painel, sem WhatsApp. Usa as mesmas regras e filtros.
  socket.on('agent:test', async ({ text } = {}, ack) => {
    try {
      text = String(text || '').trim();
      if (!text) return ack?.({ ok: false, error: 'Mensagem vazia.' });
      const check = agent.precheck({ ...config, rateLimitPerMinute: 1000 }, { contact: 'teste@painel', text, isGroup: false });
      if (check.action === 'refuse') return ack?.({ ok: true, answer: config.refusalMessage, note: check.reason });
      const answer = await agent.reply(config, 'teste@painel', text);
      ack?.({ ok: true, answer: answer ?? '(o agente optou por não responder)' });
    } catch (e) {
      ack?.({ ok: false, error: e.message });
    }
  });
  socket.on('agent:test:reset', () => agent.clearHistory('teste@painel'));
});

server.listen(PORT, () => log('sistema', `Servidor na porta ${PORT}`));

// Erros internos do whatsapp-web.js/puppeteer não devem derrubar o servidor.
process.on('uncaughtException', (e) => log('erro', `Erro não tratado: ${e.message}`));
process.on('unhandledRejection', (e) => log('erro', `Promessa rejeitada: ${e?.message || e}`));

process.on('SIGTERM', async () => {
  await stopWhatsApp();
  process.exit(0);
});
