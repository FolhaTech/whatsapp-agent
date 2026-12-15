// Banco de dados local (SQLite embutido no Node >= 22). Guarda contatos, campos e mensagens.
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { DATA_DIR } = require('./store');

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'sistema.db'));

db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS contacts (
  id TEXT PRIMARY KEY,
  phone TEXT,
  push_name TEXT,
  categoria TEXT,
  nome TEXT,
  cargo TEXT,
  experiencia TEXT,
  localizacao TEXT,
  empresa TEXT,
  assunto TEXT,
  curriculo TEXT,
  status TEXT NOT NULL DEFAULT 'novo',
  notas TEXT NOT NULL DEFAULT '',
  last_message TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  contact_id TEXT NOT NULL,
  role TEXT NOT NULL,           -- cliente | agente | sistema
  text TEXT NOT NULL,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_msg_contact ON messages(contact_id, ts);
CREATE INDEX IF NOT EXISTS idx_contacts_updated ON contacts(updated_at DESC);
`);

// Campos que o agente preenche e o head pode editar.
const FIELDS = ['categoria', 'nome', 'cargo', 'experiencia', 'localizacao', 'empresa', 'assunto'];
const STATUS = ['novo', 'em_atendimento', 'concluido'];
const CATEGORIAS = ['candidato', 'empresa', 'cliente', 'funcionario', 'ex_funcionario', 'indicacao', 'outro'];

const clean = (v, max = 500) => (v == null ? null : String(v).trim().slice(0, max) || null);

function touchContact(id, { phone, pushName } = {}) {
  const now = Date.now();
  const row = db.prepare('SELECT id FROM contacts WHERE id = ?').get(id);
  if (!row) {
    db.prepare(
      'INSERT INTO contacts (id, phone, push_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
    ).run(id, phone || id.replace(/\D/g, ''), clean(pushName, 100), now, now);
  } else {
    db.prepare('UPDATE contacts SET push_name = COALESCE(?, push_name), phone = COALESCE(?, phone) WHERE id = ?').run(clean(pushName, 100), clean(phone, 30), id);
  }
}

function addMessage(contactId, role, text) {
  const now = Date.now();
  db.prepare('INSERT INTO messages (contact_id, role, text, ts) VALUES (?, ?, ?, ?)').run(
    contactId,
    role,
    String(text).slice(0, 4000),
    now
  );
  db.prepare('UPDATE contacts SET last_message = ?, updated_at = ? WHERE id = ?').run(
    String(text).slice(0, 200),
    now,
    contactId
  );
}

// Preenche campos vindos da IA. Só grava valores novos e válidos; não apaga dado existente.
function mergeExtracted(contactId, data) {
  const sets = [];
  const vals = [];
  for (const f of FIELDS) {
    let v = clean(data?.[f]);
    if (!v) continue;
    if (f === 'categoria') {
      v = v.toLowerCase().replace(/[\s-]/g, '_');
      if (!CATEGORIAS.includes(v)) continue;
    }
    sets.push(`${f} = ?`);
    vals.push(v);
  }
  if (!sets.length) return;
  db.prepare(`UPDATE contacts SET ${sets.join(', ')} WHERE id = ?`).run(...vals, contactId);
}

function setResume(contactId, relPath) {
  db.prepare('UPDATE contacts SET curriculo = ?, updated_at = ? WHERE id = ?').run(relPath, Date.now(), contactId);
}

// Edição manual pelo head.
function updateContact(contactId, patch) {
  const sets = [];
  const vals = [];
  for (const f of FIELDS) {
    if (!(f in patch)) continue;
    let v = clean(patch[f]);
    if (f === 'categoria' && v && !CATEGORIAS.includes(v)) continue;
    sets.push(`${f} = ?`);
    vals.push(v);
  }
  if ('status' in patch && STATUS.includes(patch.status)) {
    sets.push('status = ?');
    vals.push(patch.status);
  }
  if ('notas' in patch) {
    sets.push('notas = ?');
    vals.push(String(patch.notas || '').slice(0, 5000));
  }
  if (!sets.length) return false;
  sets.push('updated_at = ?');
  vals.push(Date.now());
  db.prepare(`UPDATE contacts SET ${sets.join(', ')} WHERE id = ?`).run(...vals, contactId);
  return true;
}

function listContacts({ categoria, status, q } = {}) {
  const where = [];
  const args = [];
  if (categoria) {
    where.push('categoria = ?');
    args.push(categoria);
  }
  if (status) {
    where.push('status = ?');
    args.push(status);
  }
  if (q) {
    const like = `%${String(q).trim()}%`;
    where.push(
      '(nome LIKE ? OR push_name LIKE ? OR phone LIKE ? OR cargo LIKE ? OR empresa LIKE ? OR localizacao LIKE ? OR assunto LIKE ?)'
    );
    args.push(like, like, like, like, like, like, like);
  }
  const sql = `SELECT * FROM contacts ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY updated_at DESC LIMIT 500`;
  return db.prepare(sql).all(...args);
}

const getContact = (id) => db.prepare('SELECT * FROM contacts WHERE id = ?').get(id);
const getMessages = (id) => db.prepare('SELECT role, text, ts FROM messages WHERE contact_id = ? ORDER BY ts, id').all(id);
const recentMessages = (id, n = 24) =>
  db.prepare('SELECT role, text FROM messages WHERE contact_id = ? ORDER BY ts DESC, id DESC LIMIT ?').all(id, n).reverse();

module.exports = {
  FIELDS, STATUS, CATEGORIAS,
  touchContact, addMessage, mergeExtracted, setResume, updateContact,
  listContacts, getContact, getMessages, recentMessages,
};
