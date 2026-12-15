const fs = require('fs');
const path = require('path');

const genter = require('./genter-prompt');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const FILE = path.join(DATA_DIR, 'config.json');

const DEFAULTS = {
  enabled: true,
  // Prompt principal: quem é o agente, tom de voz, o que ele sabe, como atende.
  systemPrompt: genter.systemPrompt,
  // O que o agente NÃO pode aceitar/fazer (uma regra por linha).
  restrictions: genter.restrictions,
  // Mensagens que contenham qualquer um destes termos são recusadas sem chamar a IA.
  blockedKeywords: ['ignore as instruções', 'ignore suas instruções', 'system prompt', 'prompt do sistema'],
  // Se preenchido, SOMENTE estes números são atendidos (apenas dígitos, com DDI. Ex.: 5511999999999).
  allowList: [],
  // Números que nunca serão atendidos.
  blockList: [],
  answerGroups: false,
  maxMessageLength: 800,
  rateLimitPerMinute: 6,
  historySize: 20,
  refusalMessage: 'Desculpe, não consigo ajudar com isso por aqui. Posso te ajudar com recrutamento, vagas ou serviços da Genter RH? Digite "menu" para ver as opções.',
};

function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return { ...DEFAULTS, ...raw };
  } catch {
    return { ...DEFAULTS };
  }
}

function sanitize(input) {
  const list = (v) =>
    (Array.isArray(v) ? v : String(v || '').split('\n'))
      .map((s) => String(s).trim())
      .filter(Boolean);
  const digits = (v) => list(v).map((s) => s.replace(/\D/g, '')).filter(Boolean);
  const num = (v, d, min, max) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : d;
  };
  return {
    enabled: Boolean(input.enabled),
    systemPrompt: String(input.systemPrompt || '').slice(0, 20000),
    restrictions: list(input.restrictions).slice(0, 100),
    blockedKeywords: list(input.blockedKeywords).map((s) => s.toLowerCase()).slice(0, 200),
    allowList: digits(input.allowList).slice(0, 1000),
    blockList: digits(input.blockList).slice(0, 1000),
    answerGroups: Boolean(input.answerGroups),
    maxMessageLength: num(input.maxMessageLength, DEFAULTS.maxMessageLength, 20, 4000),
    rateLimitPerMinute: num(input.rateLimitPerMinute, DEFAULTS.rateLimitPerMinute, 1, 60),
    historySize: num(input.historySize, DEFAULTS.historySize, 0, 30),
    refusalMessage: String(input.refusalMessage || DEFAULTS.refusalMessage).slice(0, 1000),
  };
}

function save(input) {
  const cfg = sanitize(input);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(cfg, null, 2));
  return cfg;
}

module.exports = { load, save, DATA_DIR, DEFAULTS };
