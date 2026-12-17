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
const db = require('./db');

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
  // restos de um Chrome encerrado à força (travas do perfil) impedem a abertura
  for (const f of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    try {
      fs.rmSync(path.join(store.DATA_DIR, 'wwebjs_auth', 'session', f), { force: true });
    } catch {}
  }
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
  client.on('message_ack', (m, ack) => {
    if (m.fromMe) log('sistema', `Status de entrega: ${ack} (0=erro 1=enviado 2=entregue 3=lido)`);
  });
  client.on('message', (msg) => handleMessage(msg).catch((e) => log('erro', e.message)));

  try {
    await client.initialize();
  } catch (e) {
    log('erro', `Falha ao iniciar: ${e.message}`);
    waClient = null;
    const proc = client.pupBrowser?.process?.();
    try {
      await withTimeout(client.destroy(), 15000); // fecha o Chrome para permitir nova tentativa
    } catch {}
    await killBrowser(proc);
    if (attempt < 3 && myRun === runId) {
      log('sistema', `Tentando novamente (${attempt + 1}/3)...`);
      return startWhatsApp(attempt + 1, myRun);
    }
    starting = false;
    // 3 falhas seguidas: o perfil salvo provavelmente está corrompido. Apaga para gerar QR novo.
    await wipeSession();
    log('sistema', 'Sessão salva descartada. Clique em Conectar para gerar um novo QR.');
    setState({ status: 'stopped', qr: null });
  }
}

function withTimeout(p, ms) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
}

// Garante que o Chrome iniciado por nós não fique preso segurando o perfil.
async function killBrowser(proc) {
  if (!proc || proc.exitCode !== null) return;
  try {
    proc.kill('SIGKILL');
  } catch {}
  await new Promise((r) => setTimeout(r, 1000));
}

async function wipeSession() {
  const dir = path.join(store.DATA_DIR, 'wwebjs_auth');
  for (let i = 0; i < 5; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

async function stopWhatsApp({ logout = false } = {}) {
  runId++;
  starting = false;
  const c = waClient;
  if (!c) return setState({ status: 'stopped', qr: null, number: null });
  waClient = null;
  const proc = c.pupBrowser?.process?.();
  try {
    if (logout) await withTimeout(c.logout(), 15000);
  } catch {}
  try {
    await withTimeout(c.destroy(), 15000);
  } catch {}
  await killBrowser(proc);
  if (logout) await wipeSession(); // sessão inválida: garante um QR novo na próxima conexão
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

// Extração dos campos (nome, cargo, cidade...) roda em segundo plano, sem atrasar a resposta.
const extracting = new Map(); // contato -> 'running' | 'dirty'
async function scheduleExtract(contact) {
  if (extracting.has(contact)) return extracting.set(contact, 'dirty');
  try {
    do {
      extracting.set(contact, 'running');
      const rows = db.recentMessages(contact, 30).filter((r) => r.role !== 'sistema');
      const data = await agent.extractFields(rows);
      if (data) {
        db.mergeExtracted(contact, data);
        io.to('admins').emit('data:changed', { id: contact });
      }
    } while (extracting.get(contact) === 'dirty');
  } catch (e) {
    log('erro', `Extração de campos: ${e.message}`);
  } finally {
    extracting.delete(contact);
  }
}

function record(contact, role, text) {
  db.addMessage(contact, role, text);
  io.to('admins').emit('data:changed', { id: contact });
}

async function handleMessage(msg) {
  if (msg.fromMe || msg.isStatus || msg.from === 'status@broadcast') return;
  // Texto é processado normalmente. Documento (ex.: currículo em PDF) vira um aviso para o agente.
  // Outras mídias (áudio, imagem, vídeo) são ignoradas.
  const isDoc = msg.type === 'document';
  if (msg.type !== 'chat' && !isDoc) return;
  const docName = isDoc ? String(msg._data?.filename || msg.body || 'arquivo').slice(0, 120) : '';
  let text = isDoc ? `[O cliente enviou um documento: ${docName}]` : (msg.body || '').trim();
  if (!text || !config.enabled) return;

  const contact = msg.from;
  const isGroup = contact.endsWith('@g.us');

  // Filtros ANTES de baixar qualquer arquivo ou chamar a IA.
  const check = agent.precheck(config, { contact, text, isGroup });
  if (check.action === 'ignore') return log('bloqueio', `${contact}: ignorado (${check.reason})`);

  // Contatos novos chegam como "...@lid" (id interno); o telefone real vem do objeto Contact.
  let phone = contact.replace(/\D/g, '');
  let pushName = msg._data?.notifyName;
  try {
    const c = await msg.getContact();
    phone = c.number || phone;
    pushName = c.pushname || c.name || pushName;
  } catch {}
  db.touchContact(contact, { phone, pushName });

  if (check.action === 'refuse') {
    log('bloqueio', `${contact}: recusado (${check.reason})`);
    record(contact, 'cliente', text);
    record(contact, 'agente', config.refusalMessage);
    return (await msg.getChat()).sendMessage(config.refusalMessage);
  }

  if (isDoc) {
    let note = '';
    try {
      const r = await saveResume(msg, docName);
      if (r.saved) {
        log('sistema', `Currículo salvo: ${r.file}`);
        db.setResume(contact, path.relative(store.DATA_DIR, r.file));
      } else {
        log('bloqueio', `${contact}: documento não salvo (${r.reason})`);
        note = r.reason === 'não é PDF' ? ' (não é um PDF; peça o currículo em PDF)' : ' (não foi possível receber o arquivo; peça para enviar novamente em PDF de até 10 MB)';
      }
    } catch (e) {
      log('erro', `Falha ao salvar currículo: ${e.message}`);
      note = ' (não foi possível receber o arquivo; peça para enviar novamente)';
    }
    text += note;
  }

  log('cliente', `${contact}: ${text}`);
  record(contact, 'cliente', text);
  const chat = await msg.getChat();
  chat.sendStateTyping().catch(() => {});
  try {
    const answer = await agent.reply(config, contact, text);
    if (!answer) return log('bloqueio', `${contact}: agente optou por não responder`);
    const sent = await chat.sendMessage(answer);
    log('sistema', `Resposta enviada (id ${sent?.id?._serialized || '?'}, ack ${sent?.ack})`);
    log('agente', `${contact}: ${answer}`);
    record(contact, 'agente', answer);
  } catch (e) {
    log('erro', `IA: ${e.message}`);
  } finally {
    chat.clearState().catch(() => {});
    scheduleExtract(contact);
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
  // ---- Atendimentos: consulta do head ----
  const safe = (fn) => (arg, ack) => {
    try {
      ack?.({ ok: true, ...fn(arg || {}) });
    } catch (e) {
      ack?.({ ok: false, error: e.message });
    }
  };
  socket.on('conv:list', safe((f) => ({ rows: db.listContacts(f), meta: { categorias: db.CATEGORIAS, status: db.STATUS } })));
  socket.on('conv:get', safe(({ id }) => ({ contact: db.getContact(id), messages: db.getMessages(id) })));
  socket.on('conv:update', safe(({ id, patch }) => {
    if (!db.getContact(id)) throw new Error('Contato não encontrado.');
    db.updateContact(id, patch || {});
    io.to('admins').emit('data:changed', { id });
    return { contact: db.getContact(id) };
  }));
  socket.on('conv:export', safe((f) => {
    const cols = ['phone', 'push_name', 'categoria', 'nome', 'cargo', 'experiencia', 'localizacao', 'empresa', 'assunto', 'status', 'notas', 'curriculo', 'created_at', 'updated_at'];
    const esc = (v) => '"' + String(v ?? '').replace(/"/g, '""') + '"';
    const iso = (v) => (v ? new Date(v).toISOString() : '');
    const lines = db.listContacts(f).map((r) => cols.map((c) => esc(c.endsWith('_at') ? iso(r[c]) : r[c])).join(','));
    return { csv: '\uFEFF' + cols.join(',') + '\n' + lines.join('\n') };
  }));
  // Currículo: o painel recebe o arquivo pelo socket (autenticado), nunca por URL pública.
  socket.on('resume:get', safe(({ id }) => {
    const c = db.getContact(id);
    if (!c?.curriculo) throw new Error('Sem currículo.');
    const base = path.resolve(store.DATA_DIR, 'curriculos');
    const file = path.resolve(store.DATA_DIR, c.curriculo);
    if (!file.startsWith(base + path.sep)) throw new Error('Caminho inválido.');
    return { name: path.basename(file), data: fs.readFileSync(file).toString('base64') };
  }));

  socket.on('agent:test:reset', () => agent.clearHistory('teste@painel'));
});

server.listen(PORT, () => {
  log('sistema', `Servidor na porta ${PORT}`);
  // Se já existe sessão salva (QR já escaneado), reconecta sozinho ao iniciar.
  if (fs.existsSync(path.join(store.DATA_DIR, 'wwebjs_auth', 'session'))) startWhatsApp();
});

// Erros internos do whatsapp-web.js/puppeteer não devem derrubar o servidor.
process.on('uncaughtException', (e) => log('erro', `Erro não tratado: ${e.message}`));
process.on('unhandledRejection', (e) => log('erro', `Promessa rejeitada: ${e?.message || e}`));

process.on('SIGTERM', async () => {
  await stopWhatsApp();
  process.exit(0);
});
