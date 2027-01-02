require('dotenv').config({ path: require('path').join(__dirname, '.env') });
const express = require('express');
const axios   = require('axios');
const os      = require('os');
const fs      = require('fs');
const { execSync, execFile } = require('child_process');
const path    = require('path');

// ─── Logique pure (lib/) — l'I/O (fs, axios, execSync) reste ici ─────────
const { wmo } = require('./lib/render');
const { calcSpending: calcSpendingFrom, calcSpendingLast24h: calcSpendingLast24hFrom,
        calcSpendingLast7d: calcSpendingLast7dFrom, parseMeminfo: parseMeminfoFrom, formatUptime } = require('./lib/usage');
const { POUR_IA_AGENTS, normalizePourIAAgent, pourIAEstimateFromDoc,
        buildPourIACardBody: buildPourIACardBodyFrom } = require('./lib/pour-ia');
const { computePcTaskHistory } = require('./lib/pc');
const { parseParisNaive, hhmmNaive,
        hcWindows: hcWindowsFrom, hcWindowsLabel: hcWindowsLabelFrom } = require('./lib/dates');
const { currentEnergyPrice: currentEnergyPriceFrom, parseSolarValue } = require('./lib/energy');
const { renderPage } = require('./lib/page');
const { getPlugEntity, getPlugPowerEntity, smoothedPower } = require('./lib/plugs');
const { occSlotsStats, occPickModelName, occDetectEngine, occPickSlotCount, modelBasename,
        occDecodedOf, occTpsFromDecoded,
        occPickQuant, occDetectEngineFromCmdline, occIsLoading, occParseProc, occCardState,
        occKvFromText, occKvFromGeneric, occKvLabel, occKvDraftLabel, occKvPick,
        occBasaltConfigFields, occBasaltApply, occSplitProcOutput } = require('./lib/occ');
const REMOTE = require('./lib/remote');
const { mergeCardLlm } = require('./lib/pc-llm');
const { activeTasksOnPc, taskSummary, taskInProgressView, tasksPerHourFromEvents } = require('./lib/pc-tasks');
const { renderMoteursPage } = require('./lib/moteurs');


const app  = express();
app.use(express.json());
// ── Alias /dashboard → / (URL Tailscale parlante, 18/11/2026) ──────────
// https://u2404server.tail780269.ts.net/dashboard = ce même dashboard.
// Rewrite TOP-LEVEL (pas de mount) : Express 5 restaure req.url après
// next() dans un middleware monté, le rewrite doit être sans chemin.
// /dashboard → /, /dashboard/x → /x. Routes existantes intactes.
app.use((req, res, next) => {
  if (req.url.startsWith('/dashboard')) {
    req.url = req.url.replace(/^\/dashboard(?=\/|$)/, '') || '/';
  }
  next();
});
// SortableJS servi en local (pas de dep CDN : le dashboard tourne en LAN)
app.get('/sortable.min.js', (req, res) => res.sendFile(path.join(__dirname, 'sortable.min.js')));
const PORT = parseInt(process.env.PORT, 10) || 3015;
const OPENROUTER_KEY = process.env.OPENROUTER_KEY || '';
const OLLAMA_KEY = process.env.OLLAMA_KEY || '';
const KIMI_API_KEY = process.env.KIMI_API_KEY || '';
const DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY || '';
const HA_TOKEN = process.env.HA_TOKEN || '';
const CPU_COUNT = os.cpus().length;
const GB = 1048576; // kB → GB

// ─── Credits History ───────────────────────────────────────────────────────
const DATA_DIR  = path.join(__dirname, 'data');
const HISTORY_FILE = path.join(DATA_DIR, 'credits_history.json');
const MAX_HISTORY_DAYS = 30;
const MIN_INTERVAL_HOURS = 4;

// --- Watchdog extinction PC (cron */15) -----------------------------------
// Etat du watchdog d'extinction (pc-idle-watchdog.py, cron harry) — lisible dans le conteneur
// via le mount `/ -> /host`. Surchargeable par env (WATCHDOG_STATE_PATH) pour tester sur l'hote.
const WATCHDOG_STATE = process.env.WATCHDOG_STATE_PATH || '/host/home/lydstyl/.hermes/cron/output/pc-idle-watchdog/state.json';
const WATCHDOG_MAP = { louis: 'louis', marie: 'marie', boncoin: 'skillorp', gabriel: 'gabriel' };
const WATCHDOG_IDLE_MIN = 30;
const WATCHDOG_TICK_MIN = 15;
const WATCHDOG_MAX_AGE_MS = 2 * WATCHDOG_TICK_MIN * 60000; // etat plus vieux = cron mort : on se tait

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function loadHistory() {
  try {
    if (fs.existsSync(HISTORY_FILE)) {
      const data = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
      return Array.isArray(data) ? data : [];
    }
  } catch (e) {
    console.error('[credits-history] erreur lecture:', e.message);
  }
  return [];
}

function saveHistory(entries) {
  ensureDataDir();
  fs.writeFileSync(HISTORY_FILE, JSON.stringify(entries, null, 2));
}

function purgeOldEntries(entries) {
  const cutoff = Date.now() - MAX_HISTORY_DAYS * 24 * 60 * 60 * 1000;
  return entries.filter(e => new Date(e.timestamp).getTime() >= cutoff);
}

function recordCreditBalance(allCredits) {
  const entries = purgeOldEntries(loadHistory());
  const now = Date.now();
  // Vérifier qu'il n'y a pas déjà un point récent (moins de 4h)
  if (entries.length > 0) {
    const last = new Date(entries[entries.length - 1].timestamp).getTime();
    if (now - last < MIN_INTERVAL_HOURS * 60 * 60 * 1000) {
      return; // doublon trop récent
    }
  }
  const total = parseFloat(allCredits.total || '0');
  const orBal = allCredits.or && allCredits.or.ok ? parseFloat(allCredits.or.balance) : null;
  const kimiBal = allCredits.kimi && allCredits.kimi.ok ? parseFloat(allCredits.kimi.balance) : null;
  const dsBal = allCredits.deepseek && allCredits.deepseek.ok ? parseFloat(allCredits.deepseek.balance) : null;
  entries.push({
    timestamp: new Date().toISOString(),
    total: total,
    balances: { or: orBal, kimi: kimiBal, deepseek: dsBal }
  });
  saveHistory(entries);
  console.log(`[credits-history] point enregistré: total=${total}$ (${entries.length} pts)`);
}

async function collectCreditsPeriodically() {
  try {
    const credits = await getAllCredits();
    if (credits.ok) {
      recordCreditBalance(credits);
    } else {
      console.log(`[credits-history] collecte échouée, point non enregistré`);
    }
  } catch (e) {
    console.error('[credits-history] erreur collecte:', e.message);
  }
}

function startCreditsCollector() {
  ensureDataDir();
  // Premier relevé immédiat au démarrage
  collectCreditsPeriodically();
  // Puis toutes les 6 heures
  setInterval(collectCreditsPeriodically, 6 * 60 * 60 * 1000);
}

// ─── Ollama Usage ──────────────────────────────────────────────────────────
async function getOllamaUsage() {
  try {
    const r = await axios.post('https://ollama.com/api/me', {}, {
      headers: { Authorization: `Bearer ${OLLAMA_KEY}` },
      timeout: 5000,
    });
    return { plan: r.data.Plan || r.data.plan || '—', ok: true };
  } catch (e) {
    return { plan: '—', ok: false, error: e.message };
  }
}

// ─── Model Config (from openclaw.json) ──────────────────────────────────────
const OPENCLAW_CONFIG_PATH = path.join(os.homedir(), '.openclaw', 'openclaw.json');
function getModelConfig() {
  try {
    const raw = fs.readFileSync(OPENCLAW_CONFIG_PATH, 'utf8');
    const cfg = JSON.parse(raw);
    const model = cfg.agents?.defaults?.model || {};
    const list = cfg.agents?.list || [];
    const mainAgent = list.find(a => a.id === 'main');
    return {
      primary: model.primary || (mainAgent ? mainAgent.model : '—'),
      fallbacks: model.fallbacks || [],
      models: cfg.agents?.defaults?.models || {},
    };
  } catch (e) {
    return { primary: '—', fallbacks: [], models: {} };
  }
}

function resolveModelName(modelId, models) {
  // Normaliser: enlever le préfixe de provider si présent pour chercher
  const alias = models[modelId]?.alias;
  if (alias) return `${modelId} → ${alias}`;
  // Chercher parmi les workers
  const list = JSON.parse(fs.readFileSync(OPENCLAW_CONFIG_PATH, 'utf8')).agents?.list || [];
  const worker = list.find(a => a.model === modelId);
  if (worker) return worker.name || modelId;
  return modelId;
}

// ─── Spending calculation ──────────────────────────────────────────────────
function calcSpending() { return calcSpendingFrom(loadHistory(), Date.now()); }

// ─── Spending calculation (last 24 hours) ────────────────────────────────
function calcSpendingLast24h() { return calcSpendingLast24hFrom(loadHistory(), Date.now()); }

// ─── Spending calculation (last 7 days) ──────────────────────────────────
// Logique pure dans lib/usage.js ; le wrapper fournit l'historique (I/O).
function calcSpendingLast7d() { return calcSpendingLast7dFrom(loadHistory(), Date.now()); }

// ─── OpenRouter live usage (from /auth/key) ──────────────────────────────
async function getLiveUsage() {
  try {
    const r = await axios.get('https://openrouter.ai/api/v1/auth/key', {
      headers: { Authorization: `Bearer ${OPENROUTER_KEY}` },
      timeout: 5000,
    });
    const d = r.data.data;
    return { usage: d.usage || 0, usageMonthly: d.usage_monthly || 0, ok: true };
  } catch (e) {
    return { usage: 0, usageMonthly: 0, ok: false };
  }
}

async function getCredits() {
  try {
    const r = await axios.get('https://openrouter.ai/api/v1/credits', {
      headers: { Authorization: `Bearer ${OPENROUTER_KEY}` },
      timeout: 5000,
    });
    const d = r.data.data;
    return { balance: (d.total_credits - d.total_usage).toFixed(2), total: d.total_credits.toFixed(2), used: d.total_usage.toFixed(2), ok: true };
  } catch (e) {
    return { balance: '—', total: '—', used: '—', ok: false, error: e.message };
  }
}

async function getKimiCredits() {
  try {
    const r = await axios.get('https://api.moonshot.ai/v1/users/me/balance', {
      headers: { Authorization: `Bearer ${KIMI_API_KEY}` },
      timeout: 5000,
    });
    const cash = parseFloat(r.data.data?.cash_balance || 0);
    const voucher = parseFloat(r.data.data?.voucher_balance || 0);
    return { balance: (cash + voucher).toFixed(2), ok: true };
  } catch (e) {
    return { balance: '—', ok: false, error: e.message };
  }
}

async function getDeepSeekCredits() {
  try {
    const r = await axios.get('https://api.deepseek.com/user/balance', {
      headers: { Authorization: `Bearer ${DEEPSEEK_API_KEY}` },
      timeout: 5000,
    });
    const bal = parseFloat(r.data.balance_infos?.[0]?.total_balance || r.data.balance || 0);
    return { balance: bal.toFixed(2), ok: true };
  } catch (e) {
    return { balance: '—', ok: false, error: e.message };
  }
}

async function getAllCredits() {
  const [or, kimi, deepseek] = await Promise.all([getCredits(), getKimiCredits(), getDeepSeekCredits()]);
  let total = 0;
  if (or.ok && or.balance !== '—') total += parseFloat(or.balance);
  if (kimi.ok && kimi.balance !== '—') total += parseFloat(kimi.balance);
  if (deepseek.ok && deepseek.balance !== '—') total += parseFloat(deepseek.balance);
  return {
    or, kimi, deepseek,
    total: total.toFixed(2),
    ok: or.ok || kimi.ok || deepseek.ok
  };
}

// ─── Disk ──────────────────────────────────────────────────────────────────
function getDisk() {
  try {
    const { execSync } = require('child_process');
    const output = execSync('df -B1 /host', { encoding: 'utf8' });
    const lines = output.trim().split('\n');
    if (lines.length < 2) throw new Error('df output unexpected');
    // Alpine df peut wrapper → joindre toutes les lignes après le header
    const dataLine = lines.slice(1).join(' ');
    const parts = dataLine.trim().split(/\s+/);
    const totalBytes  = parseInt(parts[1]);
    const usedBytes   = parseInt(parts[2]);
    const availBytes  = parseInt(parts[3]);
    const GB_DIV = 1073741824;
    return {
      total:   (totalBytes / GB_DIV).toFixed(1),
      used:    (usedBytes  / GB_DIV).toFixed(1),
      avail:   (availBytes / GB_DIV).toFixed(1),
      usedPct: ((usedBytes / totalBytes) * 100).toFixed(1),
    };
  } catch (e) {
    return { total: '—', used: '—', avail: '—', usedPct: '0', error: e.message };
  }
}

// ─── Memory ────────────────────────────────────────────────────────────────
// I/O : lecture /proc/meminfo ; parsing pur dans lib/usage.js (parseMeminfo).
function parseMeminfo() { return parseMeminfoFrom(fs.readFileSync('/proc/meminfo', 'utf8'), GB); }

// ─── System ────────────────────────────────────────────────────────────────
function getSystem() {
  const mem    = parseMeminfo();
  const load1  = os.loadavg()[0];
  const cpuPct = Math.min(100, (load1 / CPU_COUNT) * 100).toFixed(1);
  return { cpuPct, load1: load1.toFixed(2), cpuCount: CPU_COUNT, mem, uptime: formatUptime(os.uptime()) };
}


// ─── Top Processes ───────────────────────────────────────────────
function getTopProcesses() {
  try {
    // Use host's ps via /host chroot (Alpine busybox ps doesn't support --sort)
    const output = execSync('chroot /host ps aux --sort=-%cpu | head -4', { encoding: 'utf8', timeout: 5000 });
    const lines = output.trim().split('\n');
    const result = [];
    for (let i = 1; i < lines.length; i++) {
      const parts = lines[i].trim().split(/\s+/);
      if (parts.length >= 11) {
        const cpu = parseFloat(parts[2]);
        const mem = parseFloat(parts[3]);
        const cmd = parts.slice(10).join(' ');
        result.push({ cpu, mem, cmd: cmd.substring(0, 80) });
      }
    }
    return result;
  } catch (e) {
    return [{ cpu: 0, mem: 0, cmd: 'Erreur: ' + e.message }];
  }
}

// ─── UI Helpers ────────────────────────────────────────────────────────────


// ─── Card Visibility ────────────────────────────────────────
const VISIBILITY_FILE = path.join(DATA_DIR, 'card_visibility.json');

const DEFAULT_VISIBILITY = {
  'meteo': true, 'liens': true,
  'credits': true, 'depenses': true,
  'systeme': true, 'ollama': true,
  'pc-gabriel': true, 'pc-louis': true, 'pc-marie': true, 'pc-boncoin': true, 'chart': true,
  'energie': true, 'pour-ia': true, 'pc-history': true
};

function loadCardVisibility() {
  try {
    if (fs.existsSync(VISIBILITY_FILE)) {
      const data = JSON.parse(fs.readFileSync(VISIBILITY_FILE, 'utf8'));
      return { ...DEFAULT_VISIBILITY, ...data };
    }
  } catch (e) { console.error('[card-visibility] erreur lecture:', e.message); }
  return { ...DEFAULT_VISIBILITY };
}

function saveCardVisibility(config) {
  ensureDataDir();
  fs.writeFileSync(VISIBILITY_FILE, JSON.stringify(config, null, 2));
}

// --- Card Order (glisser-deposer) -----------------------------------------
const ORDER_FILE = path.join(DATA_DIR, 'card_order.json');

// Ordre par defaut = ordre de rendu du template (cartes + graphique)
const DEFAULT_ORDER = [
  'energie', 'pour-ia', 'pc-history', 'meteo', 'liens', 'credits', 'depenses',
  'systeme', 'ollama', 'pc-gabriel', 'pc-louis', 'pc-marie', 'pc-boncoin', 'chart'
];

function loadCardOrder() {
  try {
    if (fs.existsSync(ORDER_FILE)) {
      const raw = JSON.parse(fs.readFileSync(ORDER_FILE, 'utf8'));
      const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.order) ? raw.order : []);
      const clean = [];
      list.forEach(function(id) {
        if (typeof id === 'string' && DEFAULT_ORDER.indexOf(id) !== -1 && clean.indexOf(id) === -1) clean.push(id);
      });
      // une carte absente du fichier (ajoutee apres coup) retombe en fin, dans l ordre du template
      DEFAULT_ORDER.forEach(function(id) { if (clean.indexOf(id) === -1) clean.push(id); });
      return clean;
    }
  } catch (e) { console.error('[card-order] erreur lecture:', e.message); }
  return DEFAULT_ORDER.slice();
}

function saveCardOrder(order) {
  ensureDataDir();
  const clean = [];
  if (Array.isArray(order)) {
    order.forEach(function(id) {
      if (typeof id === 'string' && DEFAULT_ORDER.indexOf(id) !== -1 && clean.indexOf(id) === -1) clean.push(id);
    });
  }
  // tableau vide ou invalide = retour a l ordre par defaut
  DEFAULT_ORDER.forEach(function(id) { if (clean.indexOf(id) === -1) clean.push(id); });
  fs.writeFileSync(ORDER_FILE, JSON.stringify(clean, null, 2));
  return clean;
}

// ─── Météo Valenciennes (Open-Meteo, sans clé) ────────────────────────────
// Prévisions 3 jours (aujourd'hui / demain / après-demain). Cache 15 min en mémoire
// pour ne pas marteler l'API à chaque refresh de page (meta refresh 30 s).
const WEATHER_CACHE = { ts: 0, data: null };
const WEATHER_TTL_MS = 15 * 60 * 1000;

// Codes météo WMO → icône + libellé (soleil / pluie en priorité)

async function getWeather() {
  if (WEATHER_CACHE.data && (Date.now() - WEATHER_CACHE.ts) < WEATHER_TTL_MS) return WEATHER_CACHE.data;
  try {
    const url = 'https://api.open-meteo.com/v1/forecast?latitude=50.3597&longitude=3.5271'
      + '&daily=weathercode,temperature_2m_max,temperature_2m_min,precipitation_probability_max,wind_speed_10m_max,wind_gusts_10m_max'
      + '&timezone=Europe%2FParis&forecast_days=3&wind_speed_unit=kn';
    const r = await axios.get(url, { timeout: 8000 });
    const d = r.data;
    const days = (d.daily && d.daily.time ? d.daily.time : []).map(function(t, i) {
      const code = d.daily.weathercode[i];
      const w = wmo(code);
      return {
        date: t,
        icon: w[0],
        label: w[1],
        tmin: d.daily.temperature_2m_min[i],
        tmax: d.daily.temperature_2m_max[i],
        rainPct: (d.daily.precipitation_probability_max && d.daily.precipitation_probability_max[i] != null) ? d.daily.precipitation_probability_max[i] : null,
        windKts: (d.daily.wind_speed_10m_max && d.daily.wind_speed_10m_max[i] != null) ? d.daily.wind_speed_10m_max[i] : null,
        gustKts: (d.daily.wind_gusts_10m_max && d.daily.wind_gusts_10m_max[i] != null) ? d.daily.wind_gusts_10m_max[i] : null
      };
    });
    WEATHER_CACHE.data = { ok: true, days: days, fetchedAt: new Date().toISOString() };
    return WEATHER_CACHE.data;
  } catch (e) {
    // API KO : on renvoie le cache même périmé (stale) plutôt que de casser la carte
    if (WEATHER_CACHE.data) return WEATHER_CACHE.data;
    return { ok: false, days: [], error: e.message };
  }
}

// ─── Liens (carte cliquable) ───────────────────────────────────────────────
const LINKS_FILE = path.join(DATA_DIR, 'links.json');
const DEFAULT_LINKS = [
  { id: 'gtd', label: 'GTD', url: 'https://gtd3.duckdns.org' }
];
function loadLinks() {
  try {
    if (fs.existsSync(LINKS_FILE)) {
      const data = JSON.parse(fs.readFileSync(LINKS_FILE, 'utf8'));
      return Array.isArray(data) && data.length ? data : DEFAULT_LINKS.slice();
    }
  } catch (e) { console.error('[links] erreur lecture:', e.message); }
  // Premier démarrage : on persiste le lien GTD par défaut
  try { ensureDataDir(); fs.writeFileSync(LINKS_FILE, JSON.stringify(DEFAULT_LINKS, null, 2)); } catch (e) {}
  return DEFAULT_LINKS.slice();
}
function saveLinks(links) {
  ensureDataDir();
  fs.writeFileSync(LINKS_FILE, JSON.stringify(links, null, 2));
}

// ─── GTD Pour IA (file écrite par le cron pour-ia-dispatch, profil ron) ───
const POUR_IA_FILE = process.env.POUR_IA_FILE || path.join(DATA_DIR, 'pour-ia.json');
const POUR_IA_LOCK_DIR = process.env.POUR_IA_LOCK_DIR || '/host/home/lydstyl/.hermes/state/pour-ia';

// Normalise une entrée `agents[]` du JSON (champs tous optionnels → jamais de crash)

// Le `pid` d'une lock est le PID du wrapper SUR L'HÔTE (192.168.3.102), pas un
// PID du conteneur → `os.kill(pid, 0)` ici testerait le namespace du conteneur
// (faux). On vérifie donc la vie via la vue en lecture seule /host/proc/<pid>.
// C'est le même critère que `lock_alive()` dans pour-ia-dispatch.py, appliqué
// en temps réel côté dashboard (le cron 15 min ne nettoie que par paquets).
function hostPidAlive(pid) {
  const n = Number(pid);
  if (!n || !Number.isFinite(n)) return false;
  try {
    // Conteneur : la vue hôte est montée en /host (namespace PID différent).
    if (fs.existsSync('/host/proc')) return fs.existsSync('/host/proc/' + n);
  } catch (e) { /* fallback ci-dessous */ }
  // Lancé directement sur l'hôte (dev, tests) : /host absent, PID déjà host.
  try { return process.kill(n, 0) && true; } catch (e) { return e && e.code === 'EPERM'; }
}

// Host LLM de chaque agent (même mapping que pour-ia-dispatch.py AGENTS). Un agent
// n'est "en cours" que si son LLM répond — sinon c'est un fantôme (machine redémarrée,
// wrapper collé mais LLM KO). Complément du check hostPidAlive() ci-dessus.
const POUR_IA_AGENT_HOSTS = { luna: '192.168.3.57', harry: '192.168.3.224', ron: '192.168.3.206', dobby: '192.168.3.249', dsh: '192.168.3.57' };
const POUR_IA_LLM_TTL_MS = 10000; // 10 s — fraîcheur du statut LLM, sans marteler les nœuds
const pourIALlmCache = {};        // { <agent>: { up: bool, ts: number } }

function refreshAgentLlmUp(agent) {
  const host = POUR_IA_AGENT_HOSTS[agent];
  if (!host) return true; // agent inconnu → on ne bloque pas l'affichage
  const now = Date.now();
  const c = pourIALlmCache[agent];
  if (c && (now - c.ts) < POUR_IA_LLM_TTL_MS) return c.up !== false;
  const last = (c && typeof c.up === 'boolean') ? c.up : false; // défaut false : pas "en cours" tant que le LLM n'a pas répondu (anti-fantôme, y.c. cold start)
  pourIALlmCache[agent] = { up: last, ts: now }; // "sonde en cours" → throttle les re-sondes
  httpGetJson(host, 8080, '/v1/models', 2500, (err) => {
    pourIALlmCache[agent] = { up: !err, ts: Date.now() };
  });
  return last;
}

function loadPourIA() {
  const out = { count: 0, tasks: [], updated_at: null, working: [], paused: [], cooldown: [], pending: 0, agents: null, agents_from_json: false };
  try {
    if (fs.existsSync(POUR_IA_FILE)) {
      const d = JSON.parse(fs.readFileSync(POUR_IA_FILE, 'utf8'));
      out.count = d.count || 0;
      out.tasks = Array.isArray(d.tasks) ? d.tasks : [];
      out.updated_at = d.updated_at || null;
      // Nouveau contrat (13/11/2026) : `agents` peut être absent → repli sur les locks.
      if (Array.isArray(d.agents) && d.agents.length) {
        out.agents = d.agents.map(normalizePourIAAgent).filter(Boolean);
        out.agents_from_json = out.agents.length > 0;
      }
    }
  } catch (e) { console.error('[pour-ia] erreur lecture file:', e.message); }
  // locks actives = agents locaux en train de traiter (1 par agent, dispatch parallèle)
  try {
    if (fs.existsSync(POUR_IA_LOCK_DIR)) {
      for (const f of fs.readdirSync(POUR_IA_LOCK_DIR)) {
        if (f.endsWith('.paused')) {
          out.paused.push(f.replace('.paused', '').toUpperCase());
          continue;
        }
        if (f.endsWith('.cooldown')) {
          // Cooldown post-échec (15 min, posé par le wrapper / clear_stale_locks) :
          // le dispatch exclut l'agent mais la carte le montrait « 🟢 dispo » →
          // Gabriel ne comprenait pas pourquoi Dispatch n'attribuait rien (12/11/2026).
          try {
            const age = Date.now() - fs.statSync(path.join(POUR_IA_LOCK_DIR, f)).mtimeMs;
            const LEFT = 15 * 60 * 1000;
            if (age < LEFT) {
              out.cooldown.push({ agent: f.replace('.cooldown', '').toUpperCase(), remaining_min: Math.max(1, Math.ceil((LEFT - age) / 60000)) });
            }
          } catch (e) { /* cooldown illisible : on l'ignore */ }
          continue;
        }
        if (!f.endsWith('.lock')) continue;
        try {
          const l = JSON.parse(fs.readFileSync(path.join(POUR_IA_LOCK_DIR, f), 'utf8'));
          // BUG FIX (GTD cmwdty49t002klq01ftwn4abt) : un fichier .lock ≠ agent vivant.
          // Si le wrapper (pid hôte) est mort — redémarrage, crash, SIGKILL — la lock
          // est orpheline et le trap du wrapper n'a pas pu la supprimer. Sans ce check,
          // la carte afficherait « HARRY sur : … » alors que Harry est éteint. On ne la
          // montre PAS comme « en cours » et on la supprime (overlay rw), comme le fait
          // clear_stale_locks() côté dispatch, mais en temps réel.
          if (!hostPidAlive(l.pid)) {
            try { fs.unlinkSync(path.join(POUR_IA_LOCK_DIR, f)); console.error('[pour-ia] lock orpheline supprimée : ' + f); } catch (e) {}
            continue;
          }
          // Wrapper vivant MAIS LLM éteint (machine redémarrée, hermes collé en attente) :
          // on ne montre PAS "sur : <tâche>" tant que le LLM ne répond pas de nouveau.
          if (!refreshAgentLlmUp(f.replace('.lock', ''))) continue;
          out.working.push({ agent: f.replace('.lock', '').toUpperCase(), task_id: l.task_id || null, task_name: l.task_name || '?', started_at: l.started_at || null });
        } catch (e) { /* lock illisible : on l'ignore */ }
      }
    }
  } catch (e) { console.error('[pour-ia] erreur lecture locks:', e.message); }
  // ─── Bloc agents (nouveau contrat) ────────────────────────────────────
  // Les locks restent la vérité TEMPS RÉEL pour les agents locaux (le JSON est
  // réécrit au tick du cron) : pause/en cours écrasent le statut du fichier.
  // Les agents API (hermione) n'ont ni lock ni flag → statut du JSON seul.
  if (out.agents) {
    const seen = {};
    out.agents.forEach(function(a) { seen[a.key] = true; });
    POUR_IA_AGENTS.forEach(function(k) { // agents locaux absents du JSON → ajoutés (boutons pause conservés)
      if (seen[k]) return;
      out.agents.push({ key: k, disp: POUR_IA_DISP[k] || k.toUpperCase(), status: 'idle', task: '', api: false, from_json: false });
    });
    out.agents.forEach(function(a) {
      const A = a.key.toUpperCase();
      const w = out.working.find(function(x) { return x.agent === A; });
      const isPaused = out.paused.indexOf(A) !== -1;
      if (isPaused) a.status = 'paused';
      else if (w) { a.status = 'running'; if (!a.task) a.task = w.task_name || ''; }
      const cd = (out.cooldown || []).find(function(c) { return c.agent === A; });
      if (cd && a.status !== 'running' && a.status !== 'paused' && !a.api) {
        a.status = 'cooldown';
        a.cooldown_min = cd.remaining_min;
      }
    });
  }
  // les tâches en cours sont dans le json (statut encore pour_ia) → on les sort de la file affichée
  const busy = new Set(out.working.map(function(w) { return w.task_id; }).filter(Boolean));
  out.tasks = out.tasks.filter(function(t) { return !busy.has(t.id); });
  out.pending = Math.max(0, out.count - busy.size);
  return out;
}

// ─── ETA file Pour IA — médiane des 100 dernières tâches du PC Marie (luna) ───
// Base de l'estimation : pc-task-history.json (collect-pc-task-history.py, cron).
// Les 100 events luna les plus récents avec dur_s valide → médiane en minutes.
// L'estimation affichée = pending × médiane (1 agent dispo, traitement séquentiel).
// I/O : lecture pc-task-history.json ; médiane pure dans lib/pour-ia.js (pourIAEstimateFromDoc).
function pourIAEstimate() {
  try {
    return pourIAEstimateFromDoc(JSON.parse(fs.readFileSync(PC_TASK_HISTORY_FILE, 'utf8')));
  } catch (e) {
    return null; // fichier absent/illisible → pas de ligne ETA, pas de crash
  }
}

// Échappement HTML côté serveur (le `esc` existant est scopé dans le handler `/`)

// ─── Brique « GTD Pour IA » : badges cible / mode et lignes agents ─────
// Le JSON porte `target` + `mode` (contrat 13/11/2026) ; si l'un manque, on le
// déduit des `tags` (agent-<clé>, mode-plan, mode-rapide) — jamais de crash.
// Une ligne par agent : pastille d'état + nom + tâche en cours + bouton pause.
// Les agents API (hermione) n'ont pas de wrapper local → pas de bouton pause.

// HTML du corps de la carte « GTD — Tâches Pour IA » (rendu serveur).
// Reutilisé par les endpoints pause / dispatch-now pour renvoyer la carte
// re-rendue au client → mise à jour instantanée, sans rechargement de page.
// Logique pure dans lib/pour-ia.js ; le wrapper ajoute l'ETA (I/O via pourIAEstimate).
function buildPourIACardBody(pourIA) {
  return buildPourIACardBodyFrom(pourIA, pourIAEstimate());
}

// API: mettre un agent GTD en pause / le reprendre (flag <agent>.paused à côté
// des .lock — pour-ia-dispatch.py exclut les agents pausés au tick suivant).
// Une tâche EN COURS n'est jamais tuée : la pause prend effet à la tâche suivante.
app.post('/api/pour-ia/pause', (req, res) => {
  const agent = String((req.body && req.body.agent) || '').toLowerCase();
  const paused = !!(req.body && req.body.paused);
  if (!POUR_IA_AGENTS.includes(agent)) {
    return res.status(400).json({ ok: false, error: 'agent inconnu (' + POUR_IA_AGENTS.join('/') + ')' });
  }
  const flag = path.join(POUR_IA_LOCK_DIR, agent + '.paused');
  try {
    if (paused) fs.writeFileSync(flag, new Date().toISOString());
    else if (fs.existsSync(flag)) fs.unlinkSync(flag);
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e) });
  }
  res.json({ ok: true, agent, paused, card_html: buildPourIACardBody(loadPourIA()) });
});

// API: lancer IMMÉDIATEMENT un tick de dispatch GTD « Pour IA » (même commande
// que le cron Hermes 15 min du profil ron) — pas besoin d'attendre le tick.
// Le conteneur ne peut pas exécuter le script hôte (pas d'accès /home/lydstyl,
// .hermes en 0700) → SSH vers le serveur lui-même (192.168.3.102) avec la clé
// id_ed25519_marie (déjà montée dans le conteneur, sans passphrase).
app.post('/api/pour-ia/dispatch-now', (req, res) => {
  const ssh = 'ssh -o StrictHostKeyChecking=no -o ConnectTimeout=8 -o BatchMode=yes -i /opt/ssh/id_ed25519_marie lydstyl@192.168.3.102';
  try {
    const out = execSync(ssh + " 'python3 /home/lydstyl/.hermes/profiles/ron/scripts/pour-ia-dispatch.py'", { timeout: 90000 }).toString().trim();
    res.json({ ok: true, output: out, card_html: buildPourIACardBody(loadPourIA()) });
  } catch (e) {
    const out = [e.stdout, e.stderr].filter(Boolean).map(String).join(' ').trim() || String(e.message);
    res.status(500).json({ ok: false, error: out.slice(0, 600) });
  }
});

// API: docteur GTD « Pour IA » — registre agents.json ↔ serveurs LLM réels.
// Détecte les dérives d'id de modèle (bug 05/12/2026 : ancien id → 404 → tâche
// gelée « IA en cours »), /slots absent (garde fail-closed), profils hors phase.
// Read-only, sans POST de preuve. exit 0/1/2 = OK / dérive / nœud KO : les trois
// portent un JSON valide sur stdout → on parse aussi bien le succès que l'échec.
app.get('/api/pour-ia/doctor', (req, res) => {
  const ssh = 'ssh -o StrictHostKeyChecking=no -o ConnectTimeout=8 -o BatchMode=yes -i /opt/ssh/id_ed25519_marie lydstyl@192.168.3.102';
  let stdout = '';
  try {
    stdout = execSync(ssh + " 'python3 /home/lydstyl/.hermes/scripts/pour-ia-doctor.py --json --skip-completion'", { timeout: 90000 }).toString();
  } catch (e) {
    stdout = String((e && e.stdout) || '');
    if (!stdout.trim()) {
      const err = [e.stdout, e.stderr].filter(Boolean).map(String).join(' ').trim() || String(e.message);
      return res.status(500).json({ ok: false, error: err.slice(0, 600) });
    }
  }
  try {
    const report = JSON.parse(stdout);
    res.json({ ok: true, report });
  } catch (e) {
    res.status(500).json({ ok: false, error: 'sortie docteur non-JSON : ' + stdout.slice(0, 300) });
  }
});

// ─── Routes ────────────────────────────────────────────────────────────────

// API: credits history
app.get('/api/credits-history', (req, res) => {
  const entries = loadHistory();
  res.json(entries);
});

// API: delegation stats
app.get('/api/delegation-stats', (req, res) => {
  try {
    // Refresh stats on each API call (fast enough)
    execSync('node ' + path.join(__dirname, 'scripts', 'scan-sessions.js'), { timeout: 15000 });
  } catch (e) { /* use cached data */ }
  const statsFile = path.join(__dirname, 'data', 'delegation-stats.json');
  try {
    const data = JSON.parse(fs.readFileSync(statsFile, 'utf8'));
    res.json(data);
  } catch (e) {
    res.json({ error: 'Stats not available', summary: { totalCost: 0, totalCalls: 0, last24hCost: 0, last24hCalls: 0 } });
  }
});

// ─── Historique tâches par PC (stats 30 j) ─────────────────────────────────
// API: stats 30 jours par PC — modèle pc-task-history/v1 (tâche [1/4], Luna).
// Source : /host/home/lydstyl/.hermes/state/pour-ia/pc-task-history.json (mount
// rw du conteneur). Les stats 30 j sont RECALCULÉES à chaque appel depuis les
// events (fenêtre fraîche « maintenant − 30 j »), indépendamment du moment où le
// collecteur (collect-pc-task-history.py) a dernier tourné. Formules identiques
// au collecteur : travail = Σ dur_s des events dans la fenêtre, énergie =
// power_w.working × durée de travail, coût = kWh × prix.
const PC_TASK_HISTORY_FILE = '/host/home/lydstyl/.hermes/state/pour-ia/pc-task-history.json';

// Calcule les stats 30 j par PC depuis le modèle (fenêtre « maintenant − 30 j »
// recalculée à CHAQUE appel, indépendant du dernier run du collecteur).
// Utilisé par l'endpoint /api/pc-task-history ET la carte « Historique tâches par PC ».
// I/O : lecture pc-task-history.json ; stats 30 j pures dans lib/pc.js (computePcTaskHistory).
function loadPcTaskHistory() {
  return computePcTaskHistory(JSON.parse(fs.readFileSync(PC_TASK_HISTORY_FILE, 'utf8')), new Date());
}

app.get('/api/pc-task-history', (req, res) => {
  try {
    const h = loadPcTaskHistory();
    if (req.query.events === '0') {
      for (const pc of Object.values(h.pcs)) delete pc.events_30d;
    }
    res.json({ ok: true, ...h });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e) });
  }
});

// HTML du corps de la carte « Historique tâches par PC (30 j) » (rendu serveur,
// tâche [4/4]). Un bloc par PC avec les 6 métriques demandées : dernière tâche
// (date + nom), nb tâches 30 j, durée travail 30 j, durée sans travail 30 j,
// coût élec 30 j (kWh + €). Grid 3×2 lisible au téléphone.

// ─── PC Health Cache ─────────────────────────────────────────────────
const pcCache = { gabriel: null, louis: null, marie: null, boncoin: null, gabrielOk: false, louisOk: false, marieOk: false, boncoinOk: false };
// Horodatage du dernier relevé RÉUSSI par PC. Le cache garde le dernier relevé quand le
// backend (FastAPI 3019/3024) est mort → sans ce flag le front affiche des données
// vieilles de plusieurs heures comme si elles étaient live (bug « LLM déjà lancé » 26/09).
const pcCacheTs = { gabriel: 0, louis: 0, marie: 0, boncoin: 0 };
// Au-delà de 3 cycles de collecte (15 s) sans succès, les données sont franchement figées.
const PC_STALE_AFTER_S = 45;

async function fetchPcHealth(name, host, port) {
  const http = require('http');
  try {
    return await new Promise((resolve, reject) => {
      let req;
      const timeout = setTimeout(() => { if (req) req.destroy(); reject(new Error('SSE read timeout')); }, 7000);
      req = http.get(`http://${host}:${port}/events`, (res) => {
        let buf = '';
        res.on('data', (chunk) => {
          buf += chunk.toString();
          const m = buf.match(/^data:\s*(\{.*?\})\n\n/m);
          if (m) {
            clearTimeout(timeout);
            req.destroy();
            try {
              const data = JSON.parse(m[1]);
              // Le collecteur répond TOUJOURS un événement SSE, y compris quand sa
              // collecte a échoué : {"error":"ssh: ... No route to host"}. Ce n'est
              // PAS un relevé frais — le prendre pour tel affichait des métriques
              // mortes comme live (_stale=false, _age_s=1) et écrasait le dernier
              // relevé valide. On le traite comme un échec : le cache garde le
              // dernier relevé réussi et pcPayload() le marque figé.
              if (data && data.error && data.cpu === undefined) {
                throw new Error(String(data.error).slice(0, 120));
              }
              pcCache[name] = data;
              pcCache[name + 'Ok'] = true;
              pcCacheTs[name] = Date.now();
              resolve(data);
            } catch (e) { reject(new Error(e.message || 'JSON parse error')); }
          }
        });
        res.on('error', (e) => { clearTimeout(timeout); reject(e); });
      });
      req.on('error', (e) => { clearTimeout(timeout); reject(e); });
    });
  } catch (e) {
    if (!pcCache[name]) pcCache[name] = { error: e.message };
    pcCache[name + 'Ok'] = false;
    return pcCache[name];
  }
}

function startPcCache() {
  const update = async () => {
    await Promise.all([
      fetchPcHealth('gabriel', '192.168.3.102', 3019),
      fetchPcHealth('louis', '192.168.3.102', 3018),
      fetchPcHealth('marie', '192.168.3.102', 3024),
      fetchPcHealth('boncoin', '192.168.3.102', 3036),
    ]);
  };
  update(); // first fetch immediately
  setInterval(update, 15000); // then every 15s
}

// --- Compte a rebours d extinction : etat du watchdog PC idle ------------
let _wdState = null;
let _wdStateTs = 0;

function loadWatchdogState() {
  const now = Date.now();
  if (_wdStateTs && (now - _wdStateTs) < 60000) return _wdState; // cache 60 s
  _wdStateTs = now;
  try {
    const mtime = fs.statSync(WATCHDOG_STATE).mtimeMs;
    // Cron mort ou desactive : l etat n est plus une prevision, on ne montre rien.
    if (now - mtime > WATCHDOG_MAX_AGE_MS) { _wdState = null; return _wdState; }
    _wdState = JSON.parse(fs.readFileSync(WATCHDOG_STATE, 'utf8'));
  } catch (e) {
    _wdState = null; // fichier absent (hors conteneur) : pas de compte a rebours
  }
  return _wdState;
}

// ⚠️ Le watchdog ecrit des heures LOCALES (Europe/Paris) SANS fuseau ("2026-10-27T11:45:40").
// Le conteneur tourne en UTC : new Date() y interprete 11:45 comme 11:45 UTC = 12:45 Paris,
// soit 1 h d avance -> idleMin negatif et compte a rebours faux. On reconstruit donc
// l instant en interpretant la chaine comme heure de Paris.


// "2026-10-27T13:23:00" -> "13:23" (les chiffres de la chaine, independamment du fuseau)

// ─── Tâche en cours sur un PC : PREUVE, pas prévision ────────────────────────
// Le compte à rebours du watchdog est une prévision d'INACTIVITÉ calculée au tick
// du cron (15 min). Entre deux ticks, une tâche peut démarrer : afficher
// « Extinction dans X min » sur un PC qui travaille n'a aucun sens (et ferait
// croire à une coupure imminente). On lit donc les preuves temps réel ici.
function readPourIALocks() {
  const out = [];
  let files = [];
  try { files = fs.readdirSync(POUR_IA_LOCK_DIR); } catch (e) { return out; }
  for (const f of files) {
    if (!f.endsWith('.lock')) continue;          // .paused / .cooldown ne sont pas des tâches
    try {
      const l = JSON.parse(fs.readFileSync(path.join(POUR_IA_LOCK_DIR, f), 'utf8'));
      out.push({ agent: f.replace(/\.lock$/, ''), task: l.task_name || '',
                 started_at: l.started_at || null, alive: hostPidAlive(l.pid) });
    } catch (e) { /* lock illisible : ignorée */ }
  }
  return out;
}

// Slots LLM occupés à l'instant (collecteur métriques, fraîcheur 15 s).
// Relevé absent ou périmé -> false : on n'invente jamais une tâche.
function pcLlmBusyNow(name) {
  const d = pcCache[name];
  if (!d || pcCache[name + 'Ok'] !== true) return false;
  return d.llm_busy === 1 || d.llm_busy === true;
}

// null si aucune tâche. Sinon liste [{ agent, task, started_at }].
// La session dsh n'est affichée que sur le PC qui la SERT (dsh_session_pc, écrit
// par le watchdog depuis le champ "provider" de la dernière requête dsh) : la
// réservation anti-extinction reste conservatoire et ne doit pas faire croire
// que tous les workers travaillent (bug signalé par Gabriel 10/12/2026).
function pcTaskInProgress(name) {
  const tasks = activeTasksOnPc(name, readPourIALocks());
  if (getDshServing(name)) tasks.push({ agent: 'dsh', task: 'session dsh en cours', started_at: null });
  if (pcLlmBusyNow(name)) tasks.push({ agent: 'llm', task: 'inférence en cours', started_at: null });
  return tasks.length ? tasks : null;
}

// null si PC non géré par le watchdog, actif ou eteint. Sinon :
//   { blocked, cronAt, shutdownAtMs, idleMin }
// blocked+busy = une tâche tourne : aucune extinction, aucun compte à rebours.
function getAutoShutdown(name) {
  const key = WATCHDOG_MAP[name];
  if (!key) return null;
  const st = loadWatchdogState();
  if (!st || !st[key]) return null;
  const pc = st[key];
  if (pc.off_since) return null;

  // Tâche en cours = preuve live -> on ne prévoit rien du tout.
  const tasks = pcTaskInProgress(name);
  if (tasks) {
    return { blocked: true, busy: true, tasks: tasks.slice(0, 3),
             label: taskSummary(tasks), cronAt: null, shutdownAtMs: null, idleMin: 0 };
  }

  // Réservé pour une session dsh sans en être le PC en service : protégé de
  // l'extinction (dsh peut basculer sur ce worker) mais AUCUNE tâche affichée.
  if (getDshReserved(name)) {
    return { blocked: true, busy: true, reserved_only: true, tasks: [],
             label: '', cronAt: null, shutdownAtMs: null, idleMin: 0 };
  }

  if (!pc.idle_since) return null;
  const startMs = parseParisNaive(pc.idle_since);
  if (startMs === null) return null;
  if (startMs > Date.now()) return null; // horloge incoherente : aucune prevision fiable
  const idleMin = Math.floor((Date.now() - startMs) / 60000);

  if (pc.blocked_by_cron) {
    return { blocked: true, busy: false, cronAt: hhmmNaive(pc.blocked_by_cron), shutdownAtMs: null, idleMin: idleMin };
  }

  // ETA = max(idle_since + IDLE_MIN, extend_until), arrondi au prochain tick
  // de 15 min du cron. extend_until = prolongation manuelle (bouton « +30 min »,
  // voir POST /api/pc-:name/extend) ; le watchdog la respecte avant d'éteindre.
  let baseMs = startMs + WATCHDOG_IDLE_MIN * 60000;
  if (pc.extend_until) {
    const extMs = parseParisNaive(pc.extend_until);
    if (extMs !== null && extMs > baseMs) baseMs = extMs;
  }
  const eta = new Date(baseMs);
  const m = eta.getMinutes();
  let add = (WATCHDOG_TICK_MIN - (m % WATCHDOG_TICK_MIN)) % WATCHDOG_TICK_MIN;
  if (add === 0 && eta.getSeconds() !== 0) add = WATCHDOG_TICK_MIN;
  if (add > 0) eta.setMinutes(m + add, 0, 0); else eta.setSeconds(0, 0);
  return { blocked: false, busy: false, cronAt: null, shutdownAtMs: eta.getTime(), idleMin: idleMin };
}

// Worker DSH : PC dont le LLM est réservé par une session dsh en cours
// (flag dsh_reserved écrit par pc-idle-watchdog.py, même fichier d'état).
function getDshReserved(name) {
  const key = WATCHDOG_MAP[name];
  if (!key) return false;
  const st = loadWatchdogState();
  return !!(st && st[key] && st[key].dsh_reserved);
}

// PC qui SERT réellement la session dsh (champ provider de la dernière requête,
// écrit par pc-idle-watchdog.py). Distinct de dsh_reserved, qui protège TOUS les
// workers de l'extinction pendant une session (dsh peut basculer de l'un à
// l'autre) : la réservation ne doit pas s'afficher comme une tâche en cours.
// État ancien (champ absent) -> repli sur dsh_reserved pour ne rien perdre.
function getDshServing(name) {
  const key = WATCHDOG_MAP[name];
  if (!key) return false;
  const st = loadWatchdogState();
  const pc = st && st[key];
  if (!pc) return false;
  if (typeof pc.dsh_session_pc === 'boolean') return pc.dsh_session_pc;
  return pc.dsh_reserved === true;
}

// Interrupteur on/off de l'extinction auto (toggle sur la carte PC du dashboard).
// Flag auto_off_disabled ecrit dans state.json par POST /api/pc-:name/auto-off ;
// le watchdog le verifie avant d'eteindre. null = PC non gere / etat indisponible
// (le front cache alors le toggle).
function getAutoOffDisabled(name) {
  const key = WATCHDOG_MAP[name];
  if (!key) return null;
  const st = loadWatchdogState();
  if (!st) return null;
  return !!(st[key] && st[key].auto_off_disabled === true);
}

// ─── Auto-kill RAM : état de la checkbox « Auto-kill RAM > 90 % » ──────
// Vérité terrain = flag /tmp/<pc>-dashboard/auto_kill_disabled SUR le PC
// (absent = ACTIVÉ — défaut demandé Gabriel 23/12/2026 : laisser de la RAM,
// un PC qui freeze coûte plus qu'un LLM tué). Le script metrics remonte
// auto_kill=0/1 ; ce fichier JSON ne sert que de repli UI quand le collecteur
// ne remonte rien (PC injoignable, script pas encore à jour, Windows).
const AUTOKILL_STATE_FILE = path.join(__dirname, 'data', 'auto-kill.json');

function loadAutoKillStates() {
  try { return JSON.parse(fs.readFileSync(AUTOKILL_STATE_FILE, 'utf8')); } catch { return {}; }
}

function saveAutoKillState(name, enabled) {
  try {
    const s = loadAutoKillStates();
    s[name] = enabled === true;
    fs.writeFileSync(AUTOKILL_STATE_FILE, JSON.stringify(s, null, 2));
  } catch (e) { console.error('auto-kill: écriture état impossible :', e.message); }
}

// auto_kill_enabled pour /api/pc-* : le champ brut du script metrics d'abord
// (survit aux reboots), repli sur le dernier état persisté (défaut : activé).
function autoKillEnabledView(name, d) {
  const raw = d && d.auto_kill;
  if (raw !== undefined && raw !== null && raw !== '') return String(raw) === '1';
  return loadAutoKillStates()[name] !== false;
}

// ─── Réponse /api/pc-* : marque les données figées ───────────────────
// Le cache survit à la mort du backend. On expose _stale / _age_s pour que le front
// n'affiche jamais un vieux relevé comme s'il était live.
function pcPayload(name) {
  const d = pcCache[name];
  if (!d) return { error: 'Waiting for data…' };
  const ts = pcCacheTs[name] || 0;
  const ageS = ts ? Math.round((Date.now() - ts) / 1000) : null;
  const fresh = pcCache[name + 'Ok'] === true;
  return Object.assign({}, d, {
    // Checkbox « Auto-kill RAM > 90 % » : vérité du PC (script metrics) d'abord,
    // repli état persisté ensuite — jamais le flag local au serveur (mauvais host).
    auto_kill_enabled: autoKillEnabledView(name, d),
    auto_shutdown: getAutoShutdown(name),
    // Tâches réellement en cours sur ce PC (locks Pour IA vivantes, session dsh,
    // inférence) — vue prête à afficher, indépendante du watchdog (demande
    // Gabriel 05/12/2026 : « je veux savoir la tâche en cours sur la carte PC »).
    tasks_in_progress: taskInProgressView(pcTaskInProgress(name)),
    dsh_reserved: getDshReserved(name),
    dsh_session_pc: getDshServing(name),
    auto_off_disabled: getAutoOffDisabled(name),
    _stale: !fresh || (ageS !== null && ageS > PC_STALE_AFTER_S),
    _age_s: ageS,
    _fetched_at: ts ? new Date(ts).toLocaleTimeString('fr-FR', { timeZone: 'Europe/Paris' }) : null,
  });
}

// LLM réellement occupé selon la sonde d'occupation (plus fiable que le
// collecteur SSH, parfois en retard) mais aucune tâche listée -> compléter
// « inférence en cours ». Sinon la carte ment sur son activité (demande Gabriel
// 11/12/2026 : savoir la tâche en cours sur la carte du PC de Gabriel, comme
// sur la carte SkillORP).
function completeLlmTaskPayload(p) {
  if (p && p.llm_busy === 1 && (!Array.isArray(p.tasks_in_progress) || !p.tasks_in_progress.length)) {
    p.tasks_in_progress = taskInProgressView([{ agent: 'llm', task: 'inférence en cours', started_at: null }]);
  }
  return p;
}

// Carte PC complète : métriques machine du collecteur + vérité du serveur LLM.
// Le collecteur SSH ne connaît qu'un nom de binaire (llama-server) et peut se
// tromper (« arrêté » alors que NInfer sert) ; la sonde HTTP et la ligne de
// commande du processus, elles, ne dépendent ni du nom du binaire ni de qui a
// lancé le serveur. mergeCardLlm fusionne les deux sans jamais inventer.
// Au démarrage à froid (aucune sonde encore en cache), on attend UNE sonde bornée
// à 4 s : la carte ne doit pas afficher « arrêté » simplement parce que personne
// n'avait encore interrogé /api/llm-occupancy.
function pcCardPayload(name, done) {
  const answer = () => {
    const src = occCardLlmSources(name);
    done(completeLlmTaskPayload(mergeCardLlm(pcPayload(name), src.node, src.proc)));
  };
  if (OCC.cache) return answer();
  let answered = false;
  const once = () => { if (answered) return; answered = true; answer(); };
  const timer = setTimeout(once, 4000);
  getOccupancy().then(() => { clearTimeout(timer); once(); })
    .catch(() => { clearTimeout(timer); once(); });
}

// API: PC Gabriel
app.get('/api/pc-gabriel', (req, res) => {
  pcCardPayload('gabriel', (p) => res.json(p));
});

// API: PC Louis
app.get('/api/pc-louis', (req, res) => {
  pcCardPayload('louis', (p) => res.json(p));
});

// API: PC Marie
app.get('/api/pc-marie', (req, res) => {
  pcCardPayload('marie', (p) => res.json(p));
});

// API: PC SkillORP (ex-carte « PC BonCoin » — backend skillorp-dashboard :3036)
// Le collecteur SSH peut ne pas connaître le moteur (NInfer) ou être en retard :
// on fusionne avec la sonde HTTP /api/llm-occupancy, qui interroge directement
// /props · /v1/models · /slots du serveur. Le collecteur reste la source du CPU,
// de la RAM, des GPU et des slots machine.
app.get('/api/pc-boncoin', (req, res) => {
  const base = pcPayload('boncoin');
  const src = occCardLlmSources('boncoin');
  if (src.node || src.proc) return res.json(completeLlmTaskPayload(mergeCardLlm(base, src.node, src.proc)));
  // Pas encore de sonde en cache : on en lance une, bornée à 4 s (la carte ne
  // doit pas attendre plus ; le prochain poll aura la valeur).
  let answered = false;
  const answer = (node) => {
    if (answered) return;
    answered = true;
    res.json(completeLlmTaskPayload(mergeCardLlm(base, node || null, src.proc)));
  };
  const timer = setTimeout(() => answer(null), 4000);
  getOccupancy().then((p) => {
    clearTimeout(timer);
    answer((p.nodes || []).find((n) => n && n.id === 'boncoin') || null);
  }).catch(() => { clearTimeout(timer); answer(null); });
});

// API: prolonger le compte à rebours d'extinction d'un PC de 30 min.
// Semantique (corrige 21/11/2026) : repousser l'ETA ACTUEL de +30 min via
// extend_until, PAS reset idle_since. Un reset idle_since ne changeait rien
// quand le PC venait de passer inactif : l'ETA est arrondi au prochain tick
// 15 min du cron et cet arrondi dominait -> bouton « +30 min » sans effet
// visible (compte a rebours fige a ~44 min). Le watchdog (tick 15 min)
// respecte extend_until et la clearing a la reprise d'activite.
// Ecriture atomique (tmp+rename) pour ne pas casser l'etat que le watchdog lit.
app.post('/api/pc-:name/extend', (req, res) => {
  const name = req.params.name;
  const key = WATCHDOG_MAP[name];
  if (!key) return res.status(400).json({ ok: false, error: 'PC non gere par le watchdog' });
  // Lecture FRAICHE (pas le cache 60 s) : reecrire un etat cache ecraserait
  // le dernier tick du watchdog.
  let st;
  try { st = JSON.parse(fs.readFileSync(WATCHDOG_STATE, 'utf8')); }
  catch (e) { return res.status(500).json({ ok: false, error: 'state.json illisible' }); }
  const pc = st[key];
  if (!pc || !pc.idle_since || pc.off_since)
    return res.status(409).json({ ok: false, error: 'Pas de compte a rebours actif sur ce PC' });
  const startMs = parseParisNaive(pc.idle_since);
  if (startMs === null) return res.status(500).json({ ok: false, error: 'idle_since illisible' });
  // ETA de base = max(idle_since + 30 min, extend_until existant) — meme formule
  // que getAutoShutdown, avant arrondi au tick.
  let baseMs = startMs + WATCHDOG_IDLE_MIN * 60000;
  if (pc.extend_until) {
    const extMs = parseParisNaive(pc.extend_until);
    if (extMs !== null && extMs > baseMs) baseMs = extMs;
  }
  const newUntil = new Date(baseMs + 30 * 60000);
  // Le watchdog ecrit des heures LOCALES de Paris SANS fuseau (datetime.now()).
  // On ecrit le meme format : un Z (UTC) ferait crasher le watchdog au tick
  // suivant (fromisoformat -> aware, soustraction naive - aware -> TypeError),
  // ce qui tue l'extinction auto du PC.
  pc.extend_until = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
  }).format(newUntil).replace(/,\s*/, 'T');
  st[key] = pc;
  try {
    const tmp = WATCHDOG_STATE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(st, null, 2));
    fs.renameSync(tmp, WATCHDOG_STATE);
    // Invalide le cache 60 s : sans ca, le GET suivant renvoie l'ancien etat
    // et le compte a rebours ne bouge pas -> le bouton parait mort.
    _wdState = null; _wdStateTs = 0;
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e) });
  }
  res.json({ ok: true, key, extend_until: pc.extend_until });
});

// Interrupteur on/off de l'extinction auto d'un PC (toggle sur la carte).
// enabled=true -> auto_off_disabled efface (le watchdog peut eteindre) ;
// enabled=false -> desactive l'extinction auto (le PC reste allume indefiniment).
// Ecrit dans state.json (tmp+rename, comme /extend). Le flag survit aux ticks du
// watchdog : il ne reecrit que ses propres cles. Le flag est volontairement
// persistant (pas de re-activation automatique au redemarrage du PC).
app.post('/api/pc-:name/auto-off', (req, res) => {
  const name = req.params.name;
  const key = WATCHDOG_MAP[name];
  if (!key) return res.status(400).json({ ok: false, error: 'PC non gere par le watchdog' });
  const enabled = !!(req.body && req.body.enabled === true);
  let st;
  try { st = JSON.parse(fs.readFileSync(WATCHDOG_STATE, 'utf8')); }
  catch (e) { return res.status(500).json({ ok: false, error: 'state.json illisible' }); }
  const pc = st[key] || {};
  pc.auto_off_disabled = !enabled;
  if (enabled) pc.auto_off_logged = null;
  st[key] = pc;
  try {
    const tmp = WATCHDOG_STATE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(st, null, 2));
    fs.renameSync(tmp, WATCHDOG_STATE);
    _wdState = null; _wdStateTs = 0;
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e) });
  }
  res.json({ ok: true, key, auto_off_disabled: !enabled });
});

// ─── LLM du PC Gabriel (192.168.3.224) : état réel par HTTP ────────────────
// Le .224 n'est pas comme Louis/Marie : le moteur qui y tourne change (Strata =
// serve/server.py + engine/strata, ou llama.cpp). `pgrep llama-server` ne voit QUE
// llama.cpp et ment donc sur Strata. Seule sonde fiable pour les deux : HTTP.
// curl n'existe pas dans l'image → module http de Node.
const LLM224_HOST = '192.168.3.224';
const LLM224_PORT = 8080;
const LLM224 = { cache: null, cacheTs: 0, busy: false, startingUntil: 0, lastModel: null };

function httpGetJson(host, port, urlPath, timeoutMs, cb) {
  let done = false;
  let req = null;
  const finish = (err, data) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    if (req) req.destroy();
    cb(err, data);
  };
  const timer = setTimeout(() => {
    if (done) return;
    done = true;
    if (req) req.destroy();
    cb(new Error('timeout ' + timeoutMs + 'ms sur ' + urlPath));
  }, timeoutMs);
  try {
    req = require('http').get({ host: host, port: port, path: urlPath, method: 'GET' }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try { finish(null, JSON.parse(body)); }
        catch (e) { finish(new Error('JSON invalide sur ' + urlPath + ' : ' + e.message)); }
      });
      res.on('error', (e) => finish(e));
    });
    req.on('error', (e) => finish(e));
  } catch (e) { finish(e); }
}

function llama224WindowOpen() { return Date.now() < LLM224.startingUntil; }
function startLlama224Window(ms) { LLM224.startingUntil = Date.now() + (ms || 180000); LLM224.cache = null; LLM224.cacheTs = 0; }
function clearLlama224Window() { LLM224.startingUntil = 0; LLM224.cache = null; LLM224.cacheTs = 0; }

// Sonde : /health (3 s) puis /v1/models (3 s) pour le nom RÉELLEMENT servi.
// running = /health répond ok · starting = sourd pendant la fenêtre de démarrage · stopped = le reste.
// force = true → ignore le cache (utilisé après un arrêt/démarrage, là où le cache mentirait).
function probeLlama224(cb, force) {
  const now = Date.now();
  const shape = (entry) => {
    const out = Object.assign({}, entry);
    out.age_s = Math.round((Date.now() - entry.ts) / 100) / 10;
    delete out.ts;
    return out;
  };
  if (!force && LLM224.cache && (now - LLM224.cacheTs) < 2000) return cb(null, shape(LLM224.cache));
  if (LLM224.busy) {
    return cb(null, LLM224.cache ? shape(LLM224.cache)
      : { state: llama224WindowOpen() ? 'starting' : 'stopped', model: null, ctx: null, images: null, health: false, age_s: 0, error: 'sonde déjà en cours' });
  }
  LLM224.busy = true;
  const done = (info, errMsg) => {
    LLM224.busy = false;
    if (!info) {
      info = {
        state: llama224WindowOpen() ? 'starting' : 'stopped',
        model: null, ctx: null, images: null, health: false, error: errMsg || null
      };
    }
    if (info.state === 'running') {
      LLM224.startingUntil = 0;               // il répond : plus de démarrage en cours
      if (info.model) LLM224.lastModel = info.model;
    }
    info.ts = Date.now();
    LLM224.cache = info;
    LLM224.cacheTs = info.ts;
    cb(null, shape(info));
  };
  httpGetJson(LLM224_HOST, LLM224_PORT, '/health', 3000, (hErr, health) => {
    if (hErr || !health || health.status !== 'ok') {
      return done(null, hErr ? hErr.message : 'health non ok');
    }
    httpGetJson(LLM224_HOST, LLM224_PORT, '/v1/models', 3000, (mErr, models) => {
      let model = health.model || LLM224.lastModel || null;
      let ctx = health.max_context || null;
      if (!mErr && models && models.data && models.data.length > 0) {
        const m0 = models.data[0];
        if (m0.id) model = m0.id;
        if (m0.meta && m0.meta.n_ctx) ctx = m0.meta.n_ctx;
      }
      // Occupation : /slots (`is_processing`) existe pour llama.cpp ET pour Strata — c'est la
      // même sémantique que le badge des cartes Louis/Marie. /status (Strata seul) enrichit
      // avec le débit ; llama.cpp répond 404 → on l'ignore, jamais bloquant.
      httpGetJson(LLM224_HOST, LLM224_PORT, '/slots', 2500, (sErr, slots) => {
        let busy = null;
        if (!sErr && Array.isArray(slots) && slots.length > 0 && slots[0] && typeof slots[0].is_processing !== 'undefined') {
          busy = slots[0].is_processing === true;
        }
        httpGetJson(LLM224_HOST, LLM224_PORT, '/status', 2500, (stErr, st) => {
          let activity = null;
          if (busy === true && !stErr && st && typeof st === 'object') {
            activity = {
              phase: st.phase || null,
              queued: (typeof st.queued === 'number') ? st.queued : null,
              generated: (typeof st.generated === 'number') ? st.generated : null,
              elapsed_s: (typeof st.elapsed_s === 'number') ? st.elapsed_s : null,
              tokens_per_s: (typeof st.tokens_per_s === 'number') ? st.tokens_per_s : null,
              max_tokens: (typeof st.max_tokens === 'number') ? st.max_tokens : null,
            };
          }
          done({
            state: 'running', model: model, ctx: ctx,
            images: health.images === true, health: true,
            busy: busy, activity: activity,
            error: mErr ? mErr.message : null
          });
        });
      });
    });
  });
}

function probeLlama224Async(force) {
  return new Promise((resolve) => probeLlama224((err, info) => resolve(info), force));
}

// ─── Qui sert réellement :8080 sur le .224 ? (moteur + modèle + prêt ou en chargement)
// Source de vérité pour le select « LLM » de la carte — 10/12/2026.
// PIÈGE mesuré : Basalt n'implémente PAS /props, donc basaltProbeEngine() rend null
// pendant tout son chargement et on croyait que rien ne servait → appuyer sur
// « Lancer le LLM » RELANÇAIT le chargement des 77,5 GiB à zéro. Basalt expose en
// revanche /health.service = "basalt" (+ loaded/loading), c'est ce qu'on lit d'abord.
function httpJsonP(urlPath, timeoutMs) {
  return new Promise((resolve) => {
    httpGetJson(LLM224_HOST, LLM224_PORT, urlPath, timeoutMs || 3000, (err, data) => {
      resolve(err ? null : data);
    });
  });
}

async function gabrielServingState() {
  const health = await httpJsonP('/health', 3000);
  if (!health || (health.status && health.status !== 'ok')) {
    return { serving: false, loaded: false, engine: '', model: '' };
  }
  const models = await httpJsonP('/v1/models', 3000);
  let model = '';
  if (models && models.data && models.data[0] && models.data[0].id) model = String(models.data[0].id);
  if (!model && health.model) model = String(health.model);
  let engine = String(health.service || '');       // Basalt : "basalt"
  if (!engine) {
    const seen = await basaltProbeEngine();          // llama.cpp / Strata : via /props
    engine = (seen && seen.engine) ? String(seen.engine) : '';
  }
  const loaded = (health.loaded === false || health.loading === true) ? false : true;
  return { serving: true, loaded: loaded, engine: engine, model: model };
}

// API: état du LLM du .224 (Strata ou llama.cpp) — c'est ce que lit la carte PC Gabriel
app.get('/api/llm-224', (req, res) => {
  probeLlama224((err, info) => {
    if (!info) {
      return res.json({ state: 'stopped', model: null, ctx: null, images: null, health: false, age_s: null, error: err ? err.message : 'sonde indisponible' });
    }
    res.json(Object.assign({ host: LLM224_HOST, port: LLM224_PORT, starting: llama224WindowOpen() }, info));
  });
});

// ─── Contrat d'occupation UNIQUE : GET /api/llm-occupancy ───────────────────
// Un seul contrat, trois consommateurs : le JS de cette page, le plugin cbar
// (plugin/llm-status.5s.sh) et le tray Windows (windows/llm-tray.ps1).
//
// Deux règles de conception, chacune payée par un bug réel :
//  1. Les sondes d'une machine partent EN PARALLÈLE (2 s max chacune). En séquence
//     (/health -> /v1/models -> /slots -> /status) une génération lente dépassait 11 s :
//     le badge n'avait jamais le temps d'apparaître avant le cycle de refresh suivant.
//  2. busy = OR(/slots[].is_processing, /status.busy). Strata annonce busy avant que le
//     slot ne soit marqué en traitement : /slots seul fait donc disparaître la tâche en
//     cours au moment exact où elle commence.
const OCC_NODES = [
  { id: 'gabriel', letter: 'G', label: 'Gabriel .224', host: LLM224_HOST, port: LLM224_PORT, engine: 'strata' },
  { id: 'marie', letter: 'M', label: 'Marie .57', host: '192.168.3.57', port: 8080, engine: 'ninfer' },
  { id: 'louis', letter: 'L', label: 'Louis .206', host: '192.168.3.206', port: 8080, engine: 'llama' },
  { id: 'boncoin', letter: 'S', label: 'SkillORP .249', host: '192.168.3.249', port: 8080, engine: 'ninfer' },
];
const OCC_CACHE_MS = 1000;      // cache court : page 3 s + plugin 5 s + tray 5 s = 1 sonde/s max
const OCC_TIMEOUT_MS = 2000;    // par appel, jamais bloquant
const OCC = { cache: null, cacheTs: 0, inflight: null, models: {}, modelsTs: {}, engines: {}, prompts: {},
  props: {}, propsTs: {},
  // Débit (t/s) des moteurs qui ne le donnent pas : `dec` = dernier relevé
  // { task, n, t } de /slots, `tps` = dernier débit calculé { tps, ts }.
  dec: {}, tps: {},
  // Relevé par PROCESSUS (SSH `ps`), dernier recours quand le serveur ne répond
  // pas en HTTP : { data: occParseProc(...), ts }. Rafraîchi en tâche de fond.
  procs: {}, procTs: {} };

// Débit d'un nœud suivi par /slots : on enregistre le compteur et, quand le relevé
// précédent décrit la MÊME tâche à moins de 20 s, on en déduit le t/s. Aucun appel
// réseau en plus (le relevé vient de la sonde d'occupation), aucun bench lancé.
function occTrackDecoded(nodeId, slots, ts) {
  const cur = occDecodedOf(slots);
  if (!cur) { delete OCC.dec[nodeId]; return; }
  const prev = OCC.dec[nodeId];
  OCC.dec[nodeId] = { task: cur.task, n: cur.n, t: ts };
  const tps = occTpsFromDecoded(prev, { task: cur.task, n: cur.n, t: ts }, 20000);
  if (tps !== null) OCC.tps[nodeId] = { tps: tps, ts: ts };
}

// t/s encore crédible pour l'affichage / l'échantillonnage : 30 s (une génération
// peut se terminer entre deux sondes sans que la dernière mesure devienne un mensonge
// sur « ce qui se passe maintenant »). Au-delà : null, on n'invente rien.
const OCC_TPS_FRESH_MS = 30000;
function occTpsFresh(nodeId, ts) {
  const m = OCC.tps[nodeId];
  if (!m || !(m.tps > 0) || (ts - m.ts) > OCC_TPS_FRESH_MS) return null;
  return m.tps;
}

// Dernier état LLM vu, persisté : un redémarrage du dashboard pendant qu'un PC est
// éteint ne doit pas effacer modèle / moteur / quantification de la carte.
const OCC_CACHE_FILE = path.join(__dirname, 'data', 'occ-cache.json');
function occLoadCache() {
  try {
    const j = JSON.parse(fs.readFileSync(OCC_CACHE_FILE, 'utf8'));
    if (j && j.models) OCC.models = j.models;
    if (j && j.engines) OCC.engines = j.engines;
    if (j && j.props) OCC.props = j.props;
    // Dernier relevé de processus : conservé seulement s'il est encore frais, pour
    // que le redémarrage du dashboard ne fasse pas retomber la carte .224 sur les
    // données (fausses) du collecteur pendant les quelques secondes du premier SSH.
    if (j && j.procs) {
      Object.keys(j.procs).forEach((id) => {
        const p = j.procs[id];
        if (p && p.data && p.ts && (Date.now() - p.ts) < OCC_PROC_FRESH_MS) OCC.procs[id] = p;
      });
    }
  } catch (e) { /* premier démarrage : pas de cache */ }
}
let occCacheTimer = null;
function occSaveCacheSoon() {
  if (occCacheTimer) return;
  occCacheTimer = setTimeout(() => {
    occCacheTimer = null;
    try { fs.writeFileSync(OCC_CACHE_FILE, JSON.stringify({ models: OCC.models, engines: OCC.engines, props: OCC.props, procs: OCC.procs })); }
    catch (e) { /* disque indisponible : on réessaiera au prochain changement */ }
  }, 5000);
}

function occJson(host, port, urlPath) {
  return new Promise((resolve) => {
    httpGetJson(host, port, urlPath, OCC_TIMEOUT_MS, (err, data) => {
      resolve({ ok: !err, data: err ? null : data, error: err ? err.message : null });
    });
  });
}

// /slots[].n_prompt_tokens = le DERNIER prompt traité (ni moyenne ni historique), n_ctx = le
// contexte DU SLOT (llama.cpp avec -np 2 renvoie le contexte par slot, pas le total).
// occSlotsStats → lib/occ.js (extrait monolithe, [1/3] Archi 25/11)

// ≈ Compactions : un serveur LLM ne voit que des requêtes HTTP, une compaction est un
// événement du HARNAIS (réécriture de l'historique). Suivi PAR SLOT : une chute de plus de
// 40 % du prompt d'UN slot, depuis un contexte gros (> 16 k tokens), = compaction probable.
// Un slot libéré (n_prompt_tokens 0) remet le suivi à zéro : une nouvelle session sur un
// slot vide ne compte plus comme compaction (faux positif historique du badge — 12/11/2026).
function occTrackSlots(nodeId, perSlot, ts, slotsValid) {
  const agg = { compactions: 0, lastDropTs: null, changedAt: null, prev: null };
  const seenIds = new Set();
  (perSlot || []).forEach((s) => {
    const key = nodeId + ':' + s.id;
    seenIds.add(key);
    const st = OCC.prompts[key] || (OCC.prompts[key] = { seen: null, changedAt: null, prev: null, compactions: 0, lastDropTs: null });
    if (s.p > 0 && st.seen !== s.p) {
      if (typeof st.seen === 'number' && st.seen > 16384 && s.p < st.seen * 0.6) {
        st.compactions += 1;
        st.lastDropTs = ts;
      }
      st.prev = st.seen;
      st.seen = s.p;
      st.changedAt = ts;
    }
    agg.compactions += st.compactions;
    if (st.lastDropTs && (!agg.lastDropTs || st.lastDropTs > agg.lastDropTs)) agg.lastDropTs = st.lastDropTs;
    if (st.changedAt && (!agg.changedAt || st.changedAt > agg.changedAt)) agg.changedAt = st.changedAt;
    if (typeof st.prev === 'number' && (agg.prev === null || st.prev > agg.prev)) agg.prev = st.prev;
  });
  // Slot libéré (absent de la liste active) → suivi remis à zéro : la prochaine session
  // ne doit pas hériter de l'ancien prompt. Sauf si /slots a échoué (pas de reset à l'aveugle).
  if (slotsValid !== false) {
    Object.keys(OCC.prompts).forEach((key) => {
      if (key.startsWith(nodeId + ':') && !seenIds.has(key)) {
        const st = OCC.prompts[key];
        st.seen = null; st.prev = null; st.changedAt = null;
      }
    });
  }
  return agg;
}

// La carte PC (collecteur SSH/Windows) répond-elle encore ? Elle distingue « serveur arrêté »
// (machine joignable, LLM éteint) de « hors ligne » (machine muette).
function occCardFresh(name) {
  const d = pcCache[name];
  if (!d) return false;
  const ts = pcCacheTs[name] || 0;
  return pcCache[name + 'Ok'] === true && ts > 0 && (Date.now() - ts) < 180000;
}

// Sous-ensemble de /props réellement exploité (le payload complet pèse ~10 Ko).
function occPropsSubset(p) {
  if (!p || typeof p !== 'object') return null;
  const dgs = p.default_generation_settings || {};
  return {
    build_info: p.build_info || null,
    model_alias: p.model_alias || null,
    model_path: p.model_path || null,
    model_ftype: p.model_ftype || null,
    total_slots: (typeof p.total_slots === 'number') ? p.total_slots : null,
    mmproj_path: p.mmproj_path || null,
    n_ctx: (typeof dgs.n_ctx === 'number') ? dgs.n_ctx : null,
    // Cache KV exposé par certains moteurs (NInfer --kv-dtype, Basalt `kv`).
    // llama.cpp ne l'expose pas dans /props : sa valeur vient de la cmdline.
    kv: p.kv || p.kv_dtype || p.kv_cache_type || null,
  };
}

// SSH de secours pour identifier le MOTEUR sur un PC ÉTEINT (aucune réponse HTTP).
// Le .224 est en dual-boot : sous Windows le compte est « Gabriel » (pas « gab »),
// et son shell est PowerShell/cmd — pas de `ps -eo args`. Sous Windows, /props
// (port 8080) reste la source préférée dès que le serveur répond ; la lecture des
// processus (lecture seule) n'est que le dernier recours quand le port se tait
// (Strata met plusieurs minutes à charger 262k de contexte).
const ENGINE_SSH = {
  gabriel: 'ssh -o StrictHostKeyChecking=no -i /opt/ssh/id_ed25519 -o ConnectTimeout=5 Gabriel@192.168.3.224',
  louis: 'ssh -o StrictHostKeyChecking=no -i /opt/ssh/id_ed25519 -o ConnectTimeout=5 gab@192.168.3.206',
  marie: 'ssh -o StrictHostKeyChecking=no -o ConnectTimeout=5 -i /opt/ssh/id_ed25519_marie gab@192.168.3.57',
  boncoin: 'ssh -o StrictHostKeyChecking=no -i /opt/ssh/id_ed25519 -o ConnectTimeout=5 gab@192.168.3.249',
};

// ⚠️ Même piège que ci-dessus : cette commande est passée en argument via SSH, donc le
// motif `grep -E` apparaît dans la ligne de commande du `bash -c` distant et `grep`
// remonte le shell lui-même (faux « moteur détecté », moteur/modèle inventés). Classes
// [x] dans chaque alternative : regex équivalente, texte littéral non auto-matchant.
const ENGINE_SSH_PS = "ps -eo args --no-headers 2>/dev/null | grep -Ei 'ninf[e]r|llama-serve[r]|serve/serve[r].py|strat[a]|basa[l]t' | grep -v grep | head -3";
// Windows : liste les moteurs connus avec leur ligne de commande (une par ligne)
// puis, pour basalt.exe, le JSON de --config (préfixe BASALTCFG) — cf.
// lib/remote.js windowsProcScript(). PowerShell est appelé en `-EncodedCommand`
// (UTF-16LE base64) : aucun guillemet à imbriquer dans ssh/cmd, plus de casse.
const WIN_PROC_PS = 'powershell -NoProfile -EncodedCommand '
  + Buffer.from(REMOTE.windowsProcScript(), 'utf16le').toString('base64');
const PROC_PROBE_CMD = { gabriel: WIN_PROC_PS };

// OS du .224 sans SSH bloquant : dernier resolveGabrielTarget() ou champ `os` du
// collecteur (relevé toutes les 15 s). null = inconnu (PC éteint) → pas de sonde
// de processus : un SSH vers le mauvais compte échouerait de toute façon.
function gabrielOsHint() {
  if (GABRIEL_SEL.target) {
    // Détection périmée (changement d'OS au reboot) : on la rafraîchit EN TÂCHE DE
    // FOND, jamais en bloquant la boucle d'événements (2 comptes × 9 s de timeout).
    if ((Date.now() - GABRIEL_SEL.ts) > 60000) refreshGabrielTargetAsync();
    return GABRIEL_SEL.target.os;
  }
  const d = pcCache.gabriel;
  if (d && (d.os === 'windows' || d.os === 'linux')) {
    refreshGabrielTargetAsync();   // confirme le compte réellement joignable
    return d.os;
  }
  refreshGabrielTargetAsync();
  return null;
}

// Même logique que resolveGabrielTarget(), mais ASYNCHRONE : la sonde de processus
// (appelée toutes les 45 s par la carte) ne doit jamais geler la page. Met à jour
// GABRIEL_SEL, que l'hint et les boutons réutilisent ensuite.
let gabrielOsBusy = false;
function refreshGabrielTargetAsync() {
  if (gabrielOsBusy) return;
  gabrielOsBusy = true;
  const ordered = gabrielTargetsOrdered();
  const step = (i) => {
    if (i >= ordered.length) {
      GABRIEL_SEL.ts = Date.now();
      gabrielOsBusy = false;
      return;
    }
    const t = ordered[i];
    require('child_process').exec(REMOTE.sshTarget(t.user) + ' "echo ' + REMOTE.OS_MARKER + '"',
      { timeout: 9000 }, (err, stdout) => {
        if (!err && String(stdout || '').indexOf(REMOTE.OS_MARKER) !== -1) {
          GABRIEL_SEL.target = Object.assign({ ssh: REMOTE.sshTarget(t.user) }, t);
          GABRIEL_SEL.ts = Date.now();
          gabrielOsBusy = false;
          return;
        }
        step(i + 1);
      });
  };
  step(0);
}

// Compte SSH + commande de sonde de processus d'un nœud, selon SON OS. Sous Pop OS
// le compte est `gab` et la sonde est POSIX (l'ancien code visait toujours
// Gabriel@ powershell et ne voyait donc jamais un Basalt lancé sous Linux).
function occProcProbeTarget(nodeId) {
  if (nodeId === 'gabriel') {
    const os = gabrielOsHint();
    if (os === 'windows') return { ssh: REMOTE.sshTarget('Gabriel'), cmd: WIN_PROC_PS, timeout: 20000 };
    if (os === 'linux') return { ssh: REMOTE.sshTarget('gab'), cmd: REMOTE.linuxProcScript(), timeout: 12000 };
    return null;
  }
  const ssh = ENGINE_SSH[nodeId];
  if (!ssh) return null;
  return { ssh: ssh, cmd: PROC_PROBE_CMD[nodeId] || (ENGINE_SSH_PS + ' || true'), timeout: 12000 };
}

// Citation POSIX d'une commande distante (les guillemets simples internes du
// PowerShell ne doivent pas être interprétés par le shell local).
function occShellQuote(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

// Sonde SSH NON BLOQUANTE : un PC éteint ne doit pas figer l'event loop du dashboard
// (execSync 8-12 s = page gelée). On lit le cache tout de suite, le résultat arrive après.
// Elle sert à DEUX choses :
//  1. identifier le moteur quand aucune sonde HTTP ne répond (étape 3 de occResolveEngine) ;
//  2. reconstruire la vérité de la carte LLM depuis la ligne de commande du processus
//     (OCC.procs) quand le serveur n'expose rien en HTTP — moteur, modèle,
//     quantification, contexte, slots. C'est ce qui rend la détection indépendante
//     du nom du binaire ET de celui qui a lancé le serveur.
const OCC_PROC_TTL_MS = 45000;      // un `ps` SSH par nœud au plus toutes les 45 s
const OCC_PROC_FRESH_MS = 180000;   // au-delà, le relevé de processus n'est plus une preuve
const occSshBusy = {};

// Analyse d'une sortie de sonde de processus (pure) : lignes `ps`/CIM + blocs
// BASALTCFG. Basalt ne met ni pack ni kv dans sa cmdline, la config les porte.
function occParseProcOutput(stdout) {
  const split = occSplitProcOutput(stdout);
  let parsed = occParseProc(split.procText, null);
  if (parsed && parsed.engine === 'basalt' && split.configs.length) {
    for (let i = 0; i < split.configs.length; i += 1) {
      const cfg = occBasaltConfigFields(split.configs[i]);
      if (cfg) { parsed = occBasaltApply(parsed, cfg); break; }
    }
  }
  return parsed;
}

// Mémorise (ou efface) le relevé d'un nœud.
function occStoreProc(nodeId, parsed) {
  const ts = Date.now();
  if (parsed) {
    OCC.procs[nodeId] = { data: parsed, ts: ts };
    if (parsed.engine) { OCC.engines[nodeId] = { engine: parsed.engine, src: 'process', ts: ts }; }
  } else {
    delete OCC.procs[nodeId];
  }
  OCC.procTs[nodeId] = ts;
  occSaveCacheSoon();
}

// Sonde de processus IMMÉDIATE (Promise) : sert aux boutons, qui ont besoin d'une
// preuve fraîche maintenant et non d'un cache de 45 s.
function probeProcNow(nodeId) {
  return new Promise((resolve) => {
    const tgt = occProcProbeTarget(nodeId);
    if (!tgt) return resolve(null);
    require('child_process').exec(tgt.ssh + ' ' + occShellQuote(tgt.cmd), { timeout: tgt.timeout }, (err, stdout) => {
      if (err) return resolve(null);          // SSH muet ≠ « aucun moteur »
      const parsed = occParseProcOutput(stdout);
      occStoreProc(nodeId, parsed);
      resolve(parsed);
    });
  });
}

function occProbeProcAsync(nodeId) {
  if (occSshBusy[nodeId]) return;
  const tgt = occProcProbeTarget(nodeId);
  if (!tgt) return;
  const now = Date.now();
  if (OCC.procTs[nodeId] && (now - OCC.procTs[nodeId]) < OCC_PROC_TTL_MS) return;
  occSshBusy[nodeId] = true;
  OCC.procTs[nodeId] = now;
  // `|| true` (POSIX) : sans ça, `grep` sans résultat sort en 1 et on confondrait
  // « aucun serveur » (info utile) avec « SSH injoignable » (pas d'info).
  // Windows n'a pas de `||` : sa commande PowerShell renvoie déjà 0 sans résultat.
  // Windows : PowerShell à froid + machine à 100 % de CPU = ~9-15 s. Un timeout
  // trop court (12 s) faisait échouer la sonde et la carte retombait « arrêté ».
  require('child_process').exec(tgt.ssh + ' ' + occShellQuote(tgt.cmd), { timeout: tgt.timeout }, (err, stdout) => {
    occSshBusy[nodeId] = false;
    if (err) {
      // Machine muette / SSH lent : on garde le dernier relevé (il vieillit) mais
      // on retente dans 15 s au lieu de 45 s — la carte .224 doit se corriger vite.
      OCC.procTs[nodeId] = Date.now() - OCC_PROC_TTL_MS + 15000;
      return;
    }
    occStoreProc(nodeId, occParseProcOutput(stdout));
  });
}

// Vérité LLM d'une carte : nœud d'occupation (HTTP) si en ligne, sinon relevé de
// processus frais, sinon rien. `llm_source` dit au front d'où vient l'état.
function occCardLlmSources(name) {
  const node = (OCC.cache && OCC.cache.nodes)
    ? OCC.cache.nodes.find((n) => n && n.id === name)
    : null;
  const p = OCC.procs[name];
  const proc = (p && p.data && (Date.now() - p.ts) < OCC_PROC_FRESH_MS) ? p.data : null;
  if (!node || node.state !== 'online') occProbeProcAsync(name);
  return { node: node, proc: proc };
}

// Moteur + provenance. Ordre de confiance :
//  1. build_info du serveur qui répond (Linux ET Windows) — aucun nom de PC en dur ;
//  2. dernier build_info vu (< 10 min) ;
//  3. PC éteint : cmdline lue en SSH (asynchrone, cache 2 min) ;
//  4. à défaut : moteur configuré (celui que démarrera « Boot LLM »).
async function occResolveEngine(node, props, state, ts, procData) {
  if (props && props.build_info && state === 'online') {
    const e = occDetectEngine(props.build_info, null);
    if (e) {
      OCC.engines[node.id] = { engine: e, src: 'probe', ts: ts };
      occSaveCacheSoon();
      return { engine: e, src: 'probe' };
    }
  }
  // Ligne de commande du processus, relue récemment : elle décrit ce qui tourne
  // MAINTENANT. Un cache « probe » peut décrire un moteur précédent (après un
  // reboot, Marie a été annoncée NInfer alors que llama-server tournait) → le
  // processus frais passe avant le cache — et avant un /props de cache hors ligne.
  if (procData && procData.engine) {
    OCC.engines[node.id] = { engine: procData.engine, src: 'process', ts: ts };
    occSaveCacheSoon();
    return { engine: procData.engine, src: 'process' };
  }
  if (props && props.build_info) {
    const e = occDetectEngine(props.build_info, null);
    if (e) {
      OCC.engines[node.id] = { engine: e, src: 'probe', ts: ts };
      occSaveCacheSoon();
      return { engine: e, src: 'probe' };
    }
  }
  const c = OCC.engines[node.id];
  // PC éteint : on rafraîchit en tâche de fond (cache 2 min) mais on répond tout de suite
  // avec le dernier moteur connu, même ancien (sinon un redémarrage du dashboard l'efface).
  if (state !== 'online' && (!c || (ts - c.ts) > 120000)) occProbeProcAsync(node.id);
  if (c && c.engine) {
    return { engine: c.engine, src: (c.src === 'process' || c.src === 'probe') ? c.src : 'last' };
  }
  return { engine: node.engine, src: 'config' };
}

async function occProbeNode(node) {
  const ts = Date.now();
  // /props pèse ~10 Ko : relu seulement s'il est inconnu ou vieux de 5 min. Il porte le
  // moteur (build_info), le modèle ET la quantification — quel que soit l'OS du serveur.
  // …et retenté à chaque cycle tant que build_info est inconnu : après un reboot du PC
  // le cache peut contenir un /props vide, et un moteur deviné faux vaut moins que rien.
  const needProps = !OCC.props[node.id] || !OCC.props[node.id].build_info
    || (Date.now() - (OCC.propsTs[node.id] || 0)) > 300000;
  // /v1/models est la sonde de VIVACITÉ la moins chère : elle répond même quand
  // /slots est lent (262k de contexte sur WiFi) ou refusé. Sans elle, un serveur
  // qui tourne passait « offline » et la carte affichait « arrêté ».
  const reqs = [
    occJson(node.host, node.port, '/slots'),
    needProps ? occJson(node.host, node.port, '/props') : Promise.resolve(null),
    occJson(node.host, node.port, '/v1/models'),
  ];
  if (node.engine === 'strata') {
    reqs.push(occJson(node.host, node.port, '/status'), occJson(node.host, node.port, '/health'));
  }
  const r = await Promise.all(reqs);
  const slotsRes = r[0];
  const propsRes = r[1];
  const modelsRes = r[2];
  const statusRes = node.engine === 'strata' ? r[3] : null;
  const healthRes = node.engine === 'strata' ? r[4] : null;

  const slots = (slotsRes && slotsRes.ok && Array.isArray(slotsRes.data)) ? slotsRes.data : null;
  const st = (statusRes && statusRes.ok && statusRes.data && typeof statusRes.data === 'object') ? statusRes.data : null;
  const health = (healthRes && healthRes.ok && healthRes.data && typeof healthRes.data === 'object') ? healthRes.data : null;
  const modelsList = (modelsRes && modelsRes.ok && modelsRes.data && Array.isArray(modelsRes.data.data))
    ? modelsRes.data.data : null;
  let props = (propsRes && propsRes.ok && propsRes.data && typeof propsRes.data === 'object') ? propsRes.data : null;
  const propsFresh = !!props;
  if (props) { OCC.props[node.id] = occPropsSubset(props); OCC.propsTs[node.id] = ts; occSaveCacheSoon(); }
  else if (OCC.props[node.id]) props = OCC.props[node.id];

  const stats = occSlotsStats(slots);
  // Débit réel : /slots de llama.cpp ne donne pas de t/s, seulement `n_decoded` —
  // on le suit ici pour que la jauge et le collecteur 5 min aient une source.
  occTrackDecoded(node.id, slots, ts);

  const loading = occIsLoading(slotsRes) || occIsLoading(propsRes) || occIsLoading(healthRes);
  // « En ligne » = le serveur a répondu sur N'IMPORTE laquelle de ses routes.
  // /props ne compte que s'il vient d'être relu (une valeur en cache ne prouve
  // pas que le serveur tourne encore) ; /v1/models et /slots, eux, sont live.
  const online = !!(slots || st || health || loading || propsFresh || modelsList);

  // Ligne de commande du processus relue récemment (SSH, lecture seule) : source
  // de vérité de secours pour moteur / modèle / poids / KV / ctx / slots quand
  // HTTP se tait (Strata charge 262k de contexte pendant plusieurs minutes).
  const procNow = OCC.procs[node.id];
  const procData = (procNow && procNow.data && (ts - procNow.ts) < OCC_PROC_FRESH_MS) ? procNow.data : null;
  const hasServingProc = !!(procData && (procData.engine || procData.model));
  // État honnête : « En cours de démarrage » quand un processus serveur vit mais
  // que le port ne répond pas encore — jamais « Arrêté » dans ce cas.
  const state = occCardState(online, hasServingProc, occCardFresh(node.id));

  let model = OCC.models[node.id] || null;
  const healthModel = (health && health.model) ? String(health.model) : null;
  // Nom réellement affichable : un model_alias qui est un CHEMIN (llama.cpp) ne doit
  // pas remplacer le nom du fichier — cf. lib/occ.js occPickModelName.
  const picked = occPickModelName(props, healthModel);
  const modelsId = modelsList && modelsList.length ? String(modelsList[0].id || '') : '';
  if (picked) model = picked;
  else if (healthModel) model = healthModel;
  else if (modelsId && !/[\\/]/.test(modelsId)) model = modelsId;
  // HTTP muet : le processus frais décrit ce qui tourne MAINTENANT et prime sur
  // le cache /props (qui peut décrire le lancement précédent).
  if (!online && procData && procData.model) model = procData.model;
  else if (!model && procData && procData.model) model = procData.model;
  if (model && /[\\/]/.test(String(model))) model = modelBasename(model) || model;
  if (model) { OCC.models[node.id] = model; OCC.modelsTs[node.id] = Date.now(); occSaveCacheSoon(); }

  // Quantification exacte : model_ftype quand il est propre (llama.cpp), sinon
  // meta.ftype de /v1/models (NInfer : seul endroit où la quant des poids est
  // exposée), sinon déduite du nom de l'artefact (NInfer « iq4xs », Strata
  // « -ud-q4_k_xl »), sinon du nom de fichier de la cmdline du processus.
  const modelsMeta = (modelsList && modelsList[0] && typeof modelsList[0] === 'object'
    && modelsList[0].meta && typeof modelsList[0].meta === 'object') ? modelsList[0].meta : null;
  const metaFtype = modelsMeta ? (modelsMeta.ftype || modelsMeta.model_ftype || null) : null;
  const quant = occPickQuant(props, model, metaFtype) || (procData && procData.quant) || null;

  // Quantification du cache KV, autodétectée : /props (NInfer --kv-dtype, Basalt `kv`)
  // → ligne de commande du processus (SSH) → cmdline remontée par le collecteur.
  const cardCmd = (pcCache[node.id] && typeof pcCache[node.id].llm_cmd === 'string'
    && pcCache[node.id].llm_cmd !== '—') ? pcCache[node.id].llm_cmd : '';
  // Deux sources « ligne de commande » peuvent coexister (relevé SSH live de la
  // sonde et llm_cmd du collecteur). Le relevé SSH décrit le processus VIVANT :
  // il passe avant le collecteur, qui peut raconter le lancement précédent.
  const cmdKv = occKvFromText(cardCmd);
  const kvCands = [(props && props.kv) ? occKvFromGeneric(props.kv) : null];
  if (procData) kvCands.push(procData.kv);
  if (cmdKv) kvCands.push(cmdKv);
  const kv = occKvPick(kvCands);
  const kvLabel = occKvLabel(kv) || '?';
  const kvDraft = occKvDraftLabel(kv) || null;
  // Il manque une information que seule la ligne de commande peut donner : on va la
  // lire en tâche de fond (throttlé 45 s, lecture seule) pour le prochain cycle.
  if ((state === 'online' || state === 'starting') && (!quant || !kv)) occProbeProcAsync(node.id);

  // Moteur réellement servi + provenance (build_info HTTP, cmdline SSH, ou configuré).
  const engInfo = await occResolveEngine(node, props, state, ts, procData);
  const engine = engInfo.engine;

  let nctx = stats.n_ctx;
  if (!nctx && procData && typeof procData.ctx === 'number') nctx = procData.ctx;
  if (!nctx && health && typeof health.max_context === 'number') nctx = health.max_context;
  if (!nctx && props && typeof props.n_ctx === 'number') nctx = props.n_ctx;
  if (!nctx && props && props.default_generation_settings && typeof props.default_generation_settings.n_ctx === 'number') {
    nctx = props.default_generation_settings.n_ctx;
  }

  const promptTokens = stats.prompt_tokens !== null ? stats.prompt_tokens
    : ((st && typeof st.prompt_tokens === 'number') ? st.prompt_tokens : null);
  const track = occTrackSlots(node.id, stats.perSlot, ts, slots !== null);

  const active = stats.active;
  const busySlots = active > 0;
  const busyStatus = !!(st && st.busy === true);
  const queued = (st && typeof st.queued === 'number') ? st.queued : 0;
  const ctxPct = (promptTokens !== null && nctx) ? Math.round((promptTokens / nctx) * 1000) / 10 : null;
  const ctxAgeS = track.changedAt ? Math.round((ts - track.changedAt) / 1000) : null;

  const errors = [];
  if (slotsRes && !slotsRes.ok) errors.push('/slots: ' + slotsRes.error);
  if (statusRes && !statusRes.ok) errors.push('/status: ' + statusRes.error);
  if (healthRes && !healthRes.ok) errors.push('/health: ' + healthRes.error);

  return {
    id: node.id, letter: node.letter, label: node.label, engine: engine,
    engine_src: engInfo.src,        // probe (HTTP) | process (SSH) | last | config
    quant: quant,                   // Q4_K_M, IQ4_XS, Q4_K_XL… déduite du serveur
    kv: kvLabel,                    // cache KV autodétecté (« K q8_0 / V q4_0 », « rk4v4 ») ou « ? »
    kv_draft: kvDraft,              // cache KV du drafter (llama.cpp -ctkd/-ctvd) si présent
    state: state, model: model, port: node.port,
    slots: occPickSlotCount(props && props.total_slots, stats.slots, stats.active)
      || (procData && procData.slots) || (state === 'online' ? 1 : 0),
    active: active,
    queued: queued,
    busy: (state === 'online') && (busySlots || busyStatus),
    busy_slots: busySlots,          // debug : ce que dit /slots
    busy_status: busyStatus,        // debug : ce que dit /status (Strata seul)
    phase: (st && st.phase) ? String(st.phase) : null,
    generated: (st && typeof st.generated === 'number') ? st.generated : null,
    // Strata/Basalt publie son propre `tokens_per_s` ; llama.cpp n'en publie aucun
    // → on sert la mesure déduite de /slots (delta de n_decoded), périmée à 30 s.
    tokens_per_s: (st && typeof st.tokens_per_s === 'number') ? st.tokens_per_s : occTpsFresh(node.id, ts),
    elapsed_s: (st && typeof st.elapsed_s === 'number') ? st.elapsed_s : null,
    prompt_tokens: promptTokens,
    prompt_prev: (typeof track.prev === 'number') ? track.prev : null,
    ctx_age_s: ctxAgeS,
    n_ctx: nctx,
    ctx_pct: ctxPct,
    compactions_est: track.compactions,
    last_compaction_at: track.lastDropTs ? new Date(track.lastDropTs).toLocaleTimeString('fr-FR', { timeZone: 'Europe/Paris' }) : null,
    vision: !!((health && health.images === true) || (props && props.mmproj_path)
      || (procData && procData.vision)),
    starting: loading || state === 'starting'
      || (node.engine === 'strata' ? llama224WindowOpen() : false),
    ts: ts,
    errors: errors,
  };
}

function getOccupancy() {
  const now = Date.now();
  if (OCC.cache && (now - OCC.cacheTs) < OCC_CACHE_MS) return Promise.resolve(OCC.cache);
  if (OCC.inflight) return OCC.inflight;   // une seule sonde à la fois, quel que soit le nombre de clients
  OCC.inflight = Promise.all(OCC_NODES.map(occProbeNode)).then((nodes) => {
    const payload = {
      ts: Date.now(),
      fetched_at: new Date().toLocaleTimeString('fr-FR', { timeZone: 'Europe/Paris' }),
      nodes: nodes,
    };
    OCC.cache = payload;
    OCC.cacheTs = Date.now();
    OCC.inflight = null;
    return payload;
  }).catch((e) => {
    OCC.inflight = null;
    if (OCC.cache) return Object.assign({}, OCC.cache, { error: e.message });
    return { ts: Date.now(), fetched_at: null, nodes: [], error: e.message };
  });
  return OCC.inflight;
}

app.get('/api/llm-occupancy', (req, res) => {
  getOccupancy().then((payload) => {
    const now = Date.now();
    res.json({
      ts: payload.ts,
      fetched_at: payload.fetched_at,
      age_s: Math.round((now - payload.ts) / 100) / 10,
      cache_ms: OCC_CACHE_MS,
      error: payload.error || null,
      nodes: (payload.nodes || []).map((n) => Object.assign({}, n, {
        age_s: Math.round((now - (n.ts || payload.ts)) / 100) / 10,
      })),
    });
  }).catch((e) => {
    res.status(500).json({ nodes: [], error: e.message });
  });
});

function sleepMs(ms) { return new Promise((r) => setTimeout(r, ms)); }

// API: débit des LLM locaux (t/s à ~100k de contexte) — c'est ce que lit la barre
// "vitesse" des cartes PC. Source = data/llm-speed.json, écrit par la mesure
// scripts/bench-llm-speed.py (relancer ce script pour rafraîchir les chiffres).
const LLM_SPEED_FILE = '/app/data/llm-speed.json';
app.get('/api/llm-speed', (req, res) => {
  try {
    const parsed = JSON.parse(require('fs').readFileSync(LLM_SPEED_FILE, 'utf8'));
    res.json(parsed);
  } catch (e) {
    res.json({ ok: false, by_node: {}, max_gen_tps: null, error: 'aucune mesure: ' + e.message });
  }
});

// ─── Collecteur de t/s réels → data/llm-speed-history.json ──────────────────
// Échantillon = tokens_per_s mesuré PAR LE SERVEUR LUI-MÊME (lu dans le cache
// d'occupation /api/llm-occupancy) quand un nœud est en génération. Coût zéro :
// aucune requête en plus vers les PC, aucun bench lancé. La moyenne 7 j en est
// la consolidation (endpoint /api/llm-speed-7d).
const LLM_SPEED_HISTORY_FILE = '/app/data/llm-speed-history.json';
const SPEED_SAMPLE_MS = 5 * 60 * 1000;           // 1 passage toutes les 5 min
const SPEED_KEEP_MS = 14 * 24 * 3600 * 1000;     // on garde 14 jours (fenêtre 7 j + marge)

function loadSpeedHistory() {
  try {
    const p = JSON.parse(require('fs').readFileSync(LLM_SPEED_HISTORY_FILE, 'utf8'));
    return (p && Array.isArray(p.samples)) ? p : { samples: [] };
  } catch (e) { return { samples: [] }; }
}

// Moteurs qui ne publient pas de débit (llama.cpp) : mesure à deux points, 2,5 s
// d'écart, sur /slots. Deux requêtes minuscules par nœud OCCUPÉ et par passage
// (≤ 4 toutes les 5 min) — c'est le prix pour que la jauge se remplisse toute seule
// quand personne n'a la page ouverte (sinon la sonde d'occupation ne tourne même pas).
async function measureNodeTps(node) {
  const a = await occJson(node.host, node.port, '/slots');
  const da = occDecodedOf(a && a.ok ? a.data : null);
  if (!da) return null;
  const t0 = Date.now();
  await sleepMs(2500);
  const b = await occJson(node.host, node.port, '/slots');
  const db = occDecodedOf(b && b.ok ? b.data : null);
  if (!db) return null;
  const tps = occTpsFromDecoded({ t: t0, task: da.task, n: da.n },
                                { t: Date.now(), task: db.task, n: db.n }, 12000);
  if (tps !== null) OCC.tps[node.id] = { tps: tps, ts: Date.now() };
  return tps;
}

async function sampleLlmSpeed() {
  let payload;
  try { payload = await getOccupancy(); } catch (e) { return; }
  const now = Date.now();
  const hist = loadSpeedHistory();
  const nodes = payload.nodes || [];
  for (let i = 0; i < nodes.length; i += 1) {
    const n = nodes[i];
    if (!n || !n.id) continue;                       // eslint-disable-line no-continue
    let tps = (typeof n.tokens_per_s === 'number' && n.tokens_per_s > 0) ? n.tokens_per_s : null;
    if (tps === null && n.state === 'online' && n.busy) {
      const cfg = OCC_NODES.find((x) => x.id === n.id);
      if (cfg) { try { tps = await measureNodeTps(cfg); } catch (e) { tps = null; } }
    }
    if (typeof tps === 'number' && tps > 0) {
      hist.samples.push({
        ts: now,
        node: n.id,
        tps: Math.round(tps * 10) / 10,
        prompt_tokens: (typeof n.prompt_tokens === 'number' && n.prompt_tokens > 0) ? n.prompt_tokens : null,
        engine: n.engine || null,                     // ère du chiffre (qwen4 vs qwen3.8…)
        model: n.model || null
      });
    }
  }
  hist.samples = hist.samples.filter((s) => (now - s.ts) <= SPEED_KEEP_MS);
  try {
    require('fs').writeFileSync(LLM_SPEED_HISTORY_FILE, JSON.stringify(hist, null, 1));
  } catch (e) { console.error('llm-speed-history write:', e.message); }
}
setInterval(sampleLlmSpeed, SPEED_SAMPLE_MS);
setTimeout(sampleLlmSpeed, 30 * 1000);   // 1er passage 30 s après le démarrage

// API: vitesse t/s des 7 derniers jours par nœud — MÉDIANE (demande Gabriel
// 16/12/2026 : « médiane de vitesse sur les sept derniers jours »). Source :
// data/llm-speed-history.json (sampleLlmSpeed — t/s RÉELS en génération, pas le
// bench statique). Repli si moins de 5 mesures sur 7 j : les 30 dernières mesures
// (window_kind le marque). avg_tps conservé pour compatibilité front.
const SPEED_MIN_SAMPLES = 5;
const SPEED_FALLBACK_MAX = 30;
app.get('/api/llm-speed-7d', (req, res) => {
  try {
    const hist = loadSpeedHistory();
    const now = Date.now();
    const cutoff = now - 7 * 24 * 3600 * 1000;
    // Regrouper par nœud : all = toutes les mesures (ordre chronologique),
    // recent = celles de la fenêtre 7 j.
    const byNode = {};
    (hist.samples || []).forEach((s) => {
      if (!s || typeof s.tps !== 'number' || !(s.tps > 0)) return;
      const e = byNode[s.node] || (byNode[s.node] = { all: [], recent: [] });
      e.all.push(s);
      if (s.ts >= cutoff) e.recent.push(s);
    });
    const med = (vals) => {
      const d = vals.slice().sort((a, b) => a - b);
      return d.length % 2 ? d[(d.length - 1) / 2] : (d[d.length / 2 - 1] + d[d.length / 2]) / 2;
    };
    let firstTs = null, lastTs = null, nAll = 0, sumAll = 0;
    Object.keys(byNode).forEach((k) => {
      const e = byNode[k];
      let use = null, kind = null;
      if (e.recent.length >= SPEED_MIN_SAMPLES) { use = e.recent; kind = '7j'; }
      else if (e.all.length >= SPEED_MIN_SAMPLES) { use = e.all.slice(-SPEED_FALLBACK_MAX); kind = '30dernieres'; }
      if (!use) { byNode[k] = { median_tps: null, avg_tps: null, samples: 0, window_kind: null, last_ts: null }; return; }
      const vals = use.map((s) => s.tps);
      const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
      const lastNodeTs = Math.max.apply(null, use.map((s) => s.ts));
      byNode[k] = {
        median_tps: Math.round(med(vals) * 10) / 10,
        avg_tps: Math.round(avg * 10) / 10,
        samples: use.length,
        window_kind: kind,
        last_ts: new Date(lastNodeTs).toISOString(),
      };
      nAll += use.length; sumAll += vals.reduce((a, b) => a + b, 0);
      const tsMin = Math.min.apply(null, use.map((s) => s.ts));
      if (!firstTs || tsMin < firstTs) firstTs = tsMin;
      if (!lastTs || lastNodeTs > lastTs) lastTs = lastNodeTs;
    });
    res.json({
      ok: true,
      window_days: 7,
      by_node: byNode,
      overall: nAll > 0
        ? { samples: nAll, avg_tps: Math.round((sumAll / nAll) * 10) / 10, first_ts: new Date(firstTs).toISOString(), last_ts: new Date(lastTs).toISOString() }
        : null
    });
  } catch (e) {
    res.json({ ok: false, by_node: {}, overall: null, error: e.message });
  }
});

// API: tâches/heure par PC — INDICATEUR DE VITESSE « nombre de tâches par heure »
// (demande Gabriel 17/11/2026, refait demande 16/12/2026 : vitesse calculée sur
// les tâches RÉCENTES). Source de vérité : pc-task-history.json, écrit par
// collect-pc-task-history.py (cron */15 min, déjà en place pour ce dashboard).
// Méthode (lib/pc-tasks.js tasksPerHourFromEvents) : tâches des 7 derniers jours
// → médiane de durée → tâches/h = 3600 / médiane. S il y a moins de 5 tâches sur
// 7 j → repli sur les 30 dernières tâches (window_kind le marque). Le détail du
// calcul (n, fenêtre, quartiles, min/max) part dans le tooltip de survol.
app.get('/api/llm-tasks-per-hour', (req, res) => {
  try {
    const h = loadPcTaskHistory();
    // Max pour l'échelle des jauges : UNIQUEMENT les agents qui ont une carte PC
    // (marie=luna, louis=ron, gabriel=harry, boncoin=dobby) — sinon un agent sans
    // carte (ex. serveur hermione) fausse l'échelle relative.
    const CARD_AGENTS = new Set(['luna', 'harry', 'ron', 'dobby']);
    const byAgent = {};
    let maxTph = 0;
    Object.keys(h.pcs).forEach((agent) => {
      const r = tasksPerHourFromEvents(h.pcs[agent].events_30d || []);
      if (r.ok && CARD_AGENTS.has(agent) && r.tasks_per_hour > maxTph) maxTph = r.tasks_per_hour;
      byAgent[agent] = r;
    });
    res.json({
      ok: true,
      generated_at: h.generated_at,
      computed_at: h.computed_at,
      window_days: 7,
      fallback_max: 30,
      by_agent: byAgent,
      max_tasks_per_hour: maxTph,
    });
  } catch (e) {
    res.json({ ok: false, by_agent: {}, error: e.message });
  }
});

// Lance une commande shell DÉTACHÉE : la requête HTTP rend la main tout de suite
// (un démarrage Strata dure 66-120 s, impossible à attendre dans une réponse HTTP).
function spawnDetached(cmd) {
  const child = require('child_process').spawn('/bin/sh', ['-c', cmd], { detached: true, stdio: 'ignore' });
  child.unref();
  return child;
}

// API: card visibility
app.get('/api/card-visibility', (req, res) => {
  res.json(loadCardVisibility());
});

app.post('/api/card-visibility', (req, res) => {
  try {
    const { cardId, visible } = req.body;
    const cfg = loadCardVisibility();
    if (cardId in cfg) {
      cfg[cardId] = visible;
      saveCardVisibility(cfg);
      res.json({ ok: true, cardId, visible });
    } else {
      res.status(400).json({ ok: false, error: 'Carte inconnue: ' + cardId });
    }
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// API: ordre des cartes (glisser-deposer)
app.get('/api/card-order', (req, res) => {
  res.json({ ok: true, order: loadCardOrder() });
});

app.post('/api/card-order', (req, res) => {
  try {
    const body = req.body || {};
    const order = saveCardOrder(body.order);
    res.json({ ok: true, order: order });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// API: liens (carte cliquable)
app.get('/api/links', (req, res) => {
  res.json({ ok: true, links: loadLinks() });
});
app.post('/api/links', (req, res) => {
  try {
    const body = req.body || {};
    const label = String(body.label || '').trim();
    const url = String(body.url || '').trim();
    if (!label || !url) return res.status(400).json({ ok: false, error: 'label et url requis' });
    // Normalise l'URL (ajoute https:// si pas de scheme)
    let u = url;
    if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
    const links = loadLinks();
    const id = 'l' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    links.push({ id: id, label: label, url: u });
    saveLinks(links);
    res.json({ ok: true, links: links });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});
app.delete('/api/links/:id', (req, res) => {
  try {
    const id = req.params.id;
    const links = loadLinks().filter(function(l) { return l.id !== id; });
    saveLinks(links);
    res.json({ ok: true, links: links });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// API: top processes
app.get('/api/top-processes', (req, res) => {
  res.json(getTopProcesses());
});

// ─── Home Assistant Smart Plug Control ───────────────────────────
const HA_BASE = 'http://192.168.3.167:8123';
const HA_HEADERS = { Authorization: `Bearer ${HA_TOKEN}`, 'Content-Type': 'application/json' };

// getPlugEntity / getPlugPowerEntity / smoothedPower → lib/plugs.js
// (extrait monolithe, [1/3] Archi 25/11 — mapping entités HA + anti-clignotement)

// API: get plug state + power
app.get('/api/pc-plug-state/:name', async (req, res) => {
  const entityId = getPlugEntity(req.params.name);
  const powerEntityId = getPlugPowerEntity(req.params.name);
  if (!entityId) return res.json({ ok: false, error: 'PC inconnu' });
  try {
    const [r, p] = await Promise.all([
      axios.get(`${HA_BASE}/api/states/${entityId}`, { headers: HA_HEADERS, timeout: 5000 }),
      powerEntityId
        ? axios.get(`${HA_BASE}/api/states/${powerEntityId}`, { headers: HA_HEADERS, timeout: 5000 }).catch(() => null)
        : Promise.resolve(null),
    ]);
    let power = null;
    if (p && p.data && p.data.state !== 'unknown' && p.data.state !== 'unavailable') {
      const parsed = parseFloat(p.data.state);
      power = isNaN(parsed) ? null : parsed;
    }
    power = smoothedPower(powerEntityId, power, r.data.state === 'on');
    // Coût au rythme actuel, au prix du kWh en vigueur (HP/HC courant)
    const priceInfo = currentEnergyPrice(loadEnergyPrices(), new Date());
    const eurH = power === null ? null : (power / 1000) * priceInfo.price;
    const eurMonth = eurH === null ? null : eurH * MONTH_HOURS;
    res.json({
      ok: true, state: r.data.state, entity_id: entityId, power,
      priceKwh: priceInfo.price, priceLabel: priceInfo.label,
      eurH: eurH, eurMonth: eurMonth
    });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

// API: toggle PC smart plug

// ─── Prix de l'énergie (config persistée) ────────────────────
const ENERGY_FILE = path.join(DATA_DIR, 'energy_prices.json');

// Projection mensuelle : 30 jours pleins (les montants « mois » sont des extrapolations
// au rythme actuel, pas une consommation mensuelle mesurée)
const MONTH_HOURS = 30 * 24;

// Tarif Bleu EDF, grille applicable au 1er août 2026 (TTC, €/kWh)
const DEFAULT_ENERGY = {
  mode: 'hphc',          // 'base' | 'hphc'
  prix_base: 0.1985,     // option Base, >= 9 kVA
  prix_hp: 0.2142,       // Heures pleines
  prix_hc: 0.1589,       // Heures creuses
  // Fenêtres heures creuses mesurées sur le compteur Linky (registres TIC) :
  // bascule HP->HC à 01:30, HC->HP à 07:00, HP->HC à 12:00, HC->HP à 14:30 (8 h/jour).
  hc_windows: [[1.5, 7], [12, 14.5]],
  prix_injection: 0      // €/kWh revendu (0 = pas de revente)
};

function loadEnergyPrices() {
  try {
    if (fs.existsSync(ENERGY_FILE)) {
      const raw = JSON.parse(fs.readFileSync(ENERGY_FILE, 'utf8'));
      return { ...DEFAULT_ENERGY, ...raw };
    }
  } catch (e) { console.error('[energy-prices] lecture:', e.message); }
  return { ...DEFAULT_ENERGY };
}

function saveEnergyPrices(patch) {
  const cfg = { ...loadEnergyPrices(), ...patch };
  ensureDataDir();
  fs.writeFileSync(ENERGY_FILE, JSON.stringify(cfg, null, 2));
  return cfg;
}

// Heure locale de Paris (le conteneur tourne en UTC)

// Fenêtres HC en heures décimales (ex. 1.5 = 01:30). Rétro-compat hc_debut/hc_fin.
// Logique pure dans lib/dates.js ; le wrapper fournit la config (I/O).
function hcWindows(cfg) { return hcWindowsFrom(cfg || loadEnergyPrices()); }


function hcWindowsLabel(cfg) { return hcWindowsLabelFrom(cfg || loadEnergyPrices()); }


// Prochaine bascule (début ou fin de fenêtre HC) après `min` minutes

// Logique pure dans lib/energy.js ; le wrapper fournit la config (I/O).
function currentEnergyPrice(cfg, date) { return currentEnergyPriceFrom(cfg || loadEnergyPrices(), date); }

// ─── Solaire : production + import réseau (HA) ────────────────
// ─── Solar Production & Grid Import ───────────────────────────
let _solaireCache = { ts: 0, data: null };


async function fetchSolarData() {
  const entities = [
    'sensor.prise_solaire_puissance',
    'sensor.prise_solaire_summation_delivered',
    'sensor.prise4_cabanon_solaire_puissance',
    'sensor.prise4_cabanon_solaire_consommation',
    'sensor.lixee_zlinky_tic_puissance_apparente',
    'sensor.lixee_zlinky_tic_consommation_partie_1',
    'sensor.lixee_zlinky_tic_consommation_partie_2'
  ];
  
  const responses = await Promise.all(
    entities.map(id => 
      axios.get(HA_BASE + '/api/states/' + id, { headers: HA_HEADERS, timeout: 5000 })
        .catch(() => null)
    )
  );

  const getVal = (idx) => {
    if (!responses[idx] || !responses[idx].data) return { val: 0, ok: false };
    return parseSolarValue(responses[idx].data.state);
  };

  const p1 = getVal(0);
  const c1 = getVal(1);
  const p2 = getVal(2);
  const c2 = getVal(3);
  const g1 = getVal(4);
  const g2 = getVal(5);
  const g3 = getVal(6);

  const prodPriseW = p1.val;
  const cumulPriseKWh = c1.val;
  const prodCabanonW = p2.val;
  const cumulCabanonKWh = c2.val;
  const gridW = g1.val;
  // Registres Linky : tranche 1 = index Heures creuses, tranche 2 = index Heures pleines
  // (mesuré : bascules 01:30/07:00/12:00/14:30 sur 8 jours de séries HA)
  const cumulGridHcKWh = g2.val;
  const cumulGridHpKWh = g3.val;
  const cumulGridKWh = cumulGridHcKWh + cumulGridHpKWh;
  const prodW = prodPriseW + prodCabanonW;

  // Estimation en euros sur 1 h au rythme actuel (TTC)
  const energyCfg = loadEnergyPrices();
  const now = new Date();
  const priceInfo = currentEnergyPrice(energyCfg, now);
  const prodEurH = (prodW / 1000) * priceInfo.price;
  const gridEurH = (gridW / 1000) * priceInfo.price;
  const prodEurMonth = prodEurH * MONTH_HOURS;
  const gridEurMonth = gridEurH * MONTH_HOURS;
  const cumulProdEur = (cumulPriseKWh + cumulCabanonKWh) * priceInfo.price;
  // Cumul réseau valorisé au vrai prix de chaque registre
  const cumulGridEur = (energyCfg.mode === 'hphc')
    ? (cumulGridHcKWh * (Number(energyCfg.prix_hc) || 0) + cumulGridHpKWh * (Number(energyCfg.prix_hp) || 0))
    : (cumulGridKWh * (Number(energyCfg.prix_base) || 0));

  const timeStr = now.toLocaleTimeString('fr-FR', { timeZone: 'Europe/Paris', hour12: false });

  return {
    ok: true,
    prodW: prodW,
    prodPriseW: prodPriseW,
    prodCabanonW: prodCabanonW,
    priseOk: p1.ok,
    cabanonOk: p2.ok,
    cumulPriseKWh: cumulPriseKWh,
    cumulCabanonKWh: cumulCabanonKWh,
    gridW: gridW,
    cumulGridKWh: cumulGridKWh,
    cumulGridOk: (g2.ok && g3.ok),
    autonomie: (gridW === 0 && prodW > 0),
    priceKwh: priceInfo.price,
    priceLabel: priceInfo.label,
    priceSlot: priceInfo.slot,
    priceMode: energyCfg.mode,
    priceNextAt: priceInfo.nextAt,
    priceNextInMin: priceInfo.nextInMin,
    hcWindowsLabel: energyCfg.mode === 'hphc' ? hcWindowsLabel(energyCfg) : '',
    prixHp: Number(energyCfg.prix_hp) || 0,
    prixHc: Number(energyCfg.prix_hc) || 0,
    cumulGridHcKWh: cumulGridHcKWh,
    cumulGridHpKWh: cumulGridHpKWh,
    prodEurH: prodEurH,
    gridEurH: gridEurH,
    prodEurMonth: prodEurMonth,
    gridEurMonth: gridEurMonth,
    monthHours: MONTH_HOURS,
    cumulProdEur: cumulProdEur,
    cumulGridEur: cumulGridEur,
    updated_at: timeStr,
    stale: false,
    age_s: 0
  };
}

app.get('/api/solaire', async (req, res) => {
  const force = req.query.force === 'true';
  const now = Date.now();
  
  if (!force && _solaireCache.data && (now - _solaireCache.ts) < 10000) {
    const age_s = Math.floor((now - _solaireCache.ts) / 1000);
    const data = { ..._solaireCache.data, age_s: age_s, stale: age_s > 10 };
    return res.json(data);
  }

  try {
    const data = await fetchSolarData();
    _solaireCache = { ts: now, data: data };
    res.json(data);
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

// ─── Solaire : historique (besoin maison = production + import EDF) ──────
// ─── Solar history (house demand = production + grid import) ─────────────
let _solaireHistCache = { ts: 0, data: null };

async function fetchSolarHistory(hours) {
  const h = Math.max(1, Math.min(72, parseInt(hours, 10) || 24));
  const end = new Date();
  const start = new Date(end.getTime() - h * 3600 * 1000);
  const entities = [
    'sensor.prise_solaire_puissance',
    'sensor.prise4_cabanon_solaire_puissance',
    'sensor.lixee_zlinky_tic_puissance_apparente'
  ];
  const responses = await Promise.all(
    entities.map(id =>
      axios.get(
        HA_BASE + '/api/history/period/' + start.toISOString()
          + '?end_time=' + end.toISOString()
          + '&minimal_changes=1&entity_id=' + id
          + '&filter_entity_id=' + id,
        { headers: HA_HEADERS, timeout: 15000 }
      ).catch(() => null)
    )
  );
  // Rééchantillonnage en buckets de 5 min (moyenne des points du bucket)
  const stepMs = 5 * 60 * 1000;
  const n = Math.round((end.getTime() - start.getTime()) / stepMs);
  const buckets = Array.from({ length: n + 1 }, (_, i) => ({
    t: start.getTime() + i * stepMs,
    sums: [0, 0, 0],
    counts: [0, 0, 0]
  }));
  responses.forEach((res, idx) => {
    if (!res || !res.data) return;
    (Array.isArray(res.data) ? res.data : []).forEach(series => {
      series.forEach(p => {
        const v = parseFloat(p.state);
        if (isNaN(v)) return;
        const t = new Date(p.last_changed).getTime();
        const bi = Math.floor((t - start.getTime()) / stepMs);
        if (bi < 0 || bi > n) return;
        buckets[bi].sums[idx] += v;
        buckets[bi].counts[idx] += 1;
      });
    });
  });
  // Forward-fill : un bucket vide reprend la valeur précédente
  const lastVal = [0, 0, 0];
  const points = buckets.map(b => {
    for (let i = 0; i < 3; i++) {
      if (b.counts[i] > 0) {
        lastVal[i] = b.sums[i] / b.counts[i];
      }
    }
    const prod = lastVal[0] + lastVal[1];
    const grid = lastVal[2];
    const need = prod + grid;
    const sat = need > 1 ? Math.round((prod / need) * 100) : 100;
    return { t: b.t, prod: Math.round(prod), grid: Math.round(grid), need: Math.round(need), sat: sat };
  });
  return { ok: true, hours: h, stepMin: 5, points: points };
}

app.get('/api/solaire-history', async (req, res) => {
  const hours = parseInt(req.query.hours, 10) || 24;
  const key = 'h' + hours;
  const now = Date.now();
  if (_solaireHistCache.data && _solaireHistCache.key === key && (now - _solaireHistCache.ts) < 10000) {
    return res.json(_solaireHistCache.data);
  }
  try {
    const data = await fetchSolarHistory(hours);
    _solaireHistCache = { ts: now, key: key, data: data };
    res.json(data);
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

// Prix du kWh : lecture / écriture (le mode et les prix sont persistés)
app.get('/api/energy-prices', (req, res) => {
  const cfg = loadEnergyPrices();
  const cur = currentEnergyPrice(cfg, new Date());
  res.json({ ok: true, ...cfg, current: cur });
});

app.post('/api/energy-prices', (req, res) => {
  try {
    const body = req.body || {};
    const patch = {};
    if (body.mode === 'base' || body.mode === 'hphc') patch.mode = body.mode;
    ['prix_base', 'prix_hp', 'prix_hc', 'prix_injection'].forEach(function (k) {
      if (body[k] !== undefined) {
        const n = Number(body[k]);
        if (isNaN(n) || n < 0 || n > 5) return;
        patch[k] = n;
      }
    });
    if (Array.isArray(body.hc_windows)) {
      const wins = body.hc_windows
        .filter(function (w) { return Array.isArray(w) && w.length === 2 && !isNaN(Number(w[0])) && !isNaN(Number(w[1])) &&
          Number(w[0]) >= 0 && Number(w[0]) <= 24 && Number(w[1]) >= 0 && Number(w[1]) <= 24; })
        .map(function (w) { return [Number(w[0]), Number(w[1])]; });
      if (wins.length) patch.hc_windows = wins;
    }
    ['hc_debut', 'hc_fin'].forEach(function (k) {
      if (body[k] !== undefined) {
        const n = parseInt(body[k], 10);
        if (!isNaN(n) && n >= 0 && n <= 23) patch[k] = n;
      }
    });
    if (!Object.keys(patch).length) return res.json({ ok: false, error: 'aucun champ valide' });
    const cfg = saveEnergyPrices(patch);
    _solaireCache = { ts: 0, data: null };  // force le recalcul au prochain appel
    res.json({ ok: true, ...cfg, current: currentEnergyPrice(cfg, new Date()) });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

app.post('/api/pc-toggle-plug', async (req, res) => {
  const { name } = req.body;
  const entityId = getPlugEntity(name);
  if (!entityId) return res.json({ ok: false, error: 'PC inconnu' });
  try {
    const stateR = await axios.get(`${HA_BASE}/api/states/${entityId}`, { headers: HA_HEADERS, timeout: 5000 });
    const currentState = stateR.data.state;
    const newAction = currentState === 'on' ? 'turn_off' : 'turn_on';
    await axios.post(`${HA_BASE}/api/services/switch/${newAction}`, { entity_id: entityId }, { headers: HA_HEADERS, timeout: 5000 });
    res.json({ ok: true, state: newAction.replace('turn_', ''), entity_id: entityId });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

// Main dashboard
app.get('/', async (req, res) => {
  const spending = calcSpending();
  const spending24h = calcSpendingLast24h();
  const spending7d = calcSpendingLast7d();
  const [credits, sys, ollama, live, weather, links] = await Promise.all([
    getAllCredits(), Promise.resolve(getSystem()), getOllamaUsage(), getLiveUsage(),
    getWeather(), Promise.resolve(loadLinks())
  ]);
  const mem = sys.mem;
  const disk = getDisk();

  // ─── GTD Pour IA : queue de tâches pour agents locaux ───────────────────
  const pourIA = loadPourIA();
  const pourIAEst = pourIAEstimate();

  // ─── Historique tâches par PC (30 j) : modèle lu ici (I/O), rendu dans lib/page ─
  let pcHistory = null;
  try { pcHistory = loadPcTaskHistory(); } catch (e) { /* carte → "indisponible" */ }

  // ─── Rendu : logique pure dans lib/page.js (template + helpers de rendu) ──
  const html = renderPage({
    spending, spending24h, spending7d, credits, sys, mem, disk,
    ollama, live, weather, links, pourIA, pourIAEst, pcHistory,
    visibility: loadCardVisibility(), cardOrder: loadCardOrder()
  });

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.end(html);
});


// ─── Moteurs LLM : page de doc pour configurer les harnais (hermes/dsh/pi) ─
// Demande (tâche cmx4nfbwf0060pq01xnf8lw4j, 01/12/2026) : une page qui donne,
// pour chaque PC (Gabriel, Marie, Louis, SkillORP), le couple
// moteur d'inférence + LLM local et les blocs de config prêts à coller dans
// n'importe quel harnais. Auto-maintenue : l'état (moteur, modèle, quant,
// contexte) vient de la sonde d'occupation (getOccupancy, cache 1 s) et les
// snippets sont GÉNÉRÉS depuis ces données — la doc se met à jour toute
// seule. Le contexte stable (hardware, scripts de lancement, notes) est dans
// data/llm-nodes.json (monté rw, relu après 30 s sans restart).
let llmNodesCache = { ts: 0, data: null };
function loadLlmNodes() {
  if (llmNodesCache.data && Date.now() - llmNodesCache.ts < 30000) return llmNodesCache.data;
  try {
    const j = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'llm-nodes.json'), 'utf8'));
    llmNodesCache = { ts: Date.now(), data: Array.isArray(j) ? j : [] };
  } catch (e) { llmNodesCache = { ts: Date.now(), data: [] }; }
  return llmNodesCache.data;
}

app.get('/moteurs', async (req, res) => {
  let liveNodes = [];
  try { liveNodes = ((await getOccupancy()) || {}).nodes || []; } catch (e) { liveNodes = []; }
  const ts = new Date().toLocaleTimeString('fr-FR', { timeZone: 'Europe/Paris', hour12: false });
  const html = renderMoteursPage({ staticNodes: loadLlmNodes(), liveNodes, ts });
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.end(html);
});

// ─── Boot + LLM : allumer la prise → attendre le boot SSH → lancer le LLM ───
// Un seul appui, trois étapes, un état lisible par la carte. Contraintes de
// conception (chacune évite un échec silencieux) :
//  · la requête HTTP ne dure jamais plus de quelques ms : le travail est un JOB
//    en mémoire, le front lit l avancement (GET /api/pc-boot/:pc) toutes les 4 s ;
//  · on n allume JAMAIS une prise vers OFF (le PC peut héberger ce dashboard) :
//    cette fonctionnalité ne fait que turn_on ;
//  · une machine déjà debout ne fait pas perdre 5 min d attente : la sonde SSH
//    est immédiate, l attente ne dure que ce que le boot dure ;
//  · le LLM n est déclaré prêt que quand /health répond 200 côté machine
//    (pgrep prouve un process, pas un modèle chargé).
const BOOT_TARGETS = {
  gabriel: { ip: '192.168.3.224', ssh: 'ssh -o StrictHostKeyChecking=no -i /opt/ssh/id_ed25519 -o ConnectTimeout=6 gab@192.168.3.224' },
  louis:   { ip: '192.168.3.206', ssh: 'ssh -o StrictHostKeyChecking=no -i /opt/ssh/id_ed25519 -o ConnectTimeout=6 gab@192.168.3.206' },
  marie:   { ip: '192.168.3.57',  ssh: 'ssh -o StrictHostKeyChecking=no -o ConnectTimeout=6 -i /opt/ssh/id_ed25519_marie gab@192.168.3.57' },
  boncoin: { ip: '192.168.3.249', ssh: 'ssh -o StrictHostKeyChecking=no -i /opt/ssh/id_ed25519 -o ConnectTimeout=6 gab@192.168.3.249' },
};
const BOOT_POLL_MS = 8000;      // sonde SSH pendant le boot
const BOOT_WAIT_MS = 300000;    // 5 min : BIOS + OS (le .224 peut afficher GRUB)
// Durée de coupure d'un cycle de prise. 25 s : en dessous, l'alim garde sa charge et
// la machine ne repart pas (mesuré sur Louis le 04/12/2026 — 14 s = 0 W, 30 s = boot).
const BOOT_PLUG_OFF_MS = 25000;
const LLM_WAIT_MS  = 420000;    // 7 min : chargement (Strata 66-120 s, GGUF 27B ~60 s)
const bootJobs = {};            // pc -> job en mémoire

function bootElapsedS(job) { return Math.round((Date.now() - job.startedAt) / 1000); }

function bootStep(job, text) {
  job.steps.push({ s: bootElapsedS(job), text: text });
  if (job.steps.length > 8) job.steps.shift();
}

function bootPublic(job) {
  if (!job) return { ok: true, idle: true, done: true, phase: 'idle', steps: [] };
  return {
    ok: !!job.ok, idle: false, pc: job.pc, phase: job.phase, done: job.done, error: job.error,
    elapsedS: bootElapsedS(job),
    lastStep: job.steps.length ? job.steps[job.steps.length - 1].text : '',
    steps: job.steps,
  };
}

async function haSwitchState(entityId) {
  const r = await axios.get(`${HA_BASE}/api/states/${entityId}`, { headers: HA_HEADERS, timeout: 5000 });
  return r.data.state;
}

async function haSwitchOn(entityId) {
  await axios.post(`${HA_BASE}/api/services/switch/turn_on`, { entity_id: entityId }, { headers: HA_HEADERS, timeout: 5000 });
}

function sshReachable(ssh) {
  try {
    return execSync(ssh + " 'echo UP'", { timeout: 20000 }).toString().indexOf('UP') !== -1;
  } catch (e) { return false; }
}

// ─── .224 DUAL-BOOT : compte + OS réels ────────────────────────────────────
// Sous Windows le compte SSH est `Gabriel` (pas `gab`) et tout passe par
// PowerShell/cmd. Sous Pop OS c'est `gab` + commandes POSIX. Le compte n'existe
// que sur SON OS : un `echo` réussi suffit à identifier l'OS. Résultat en cache
// 60 s (2 connexions SSH seulement quand l'état change).
const GABRIEL_SEL = { target: null, ts: 0 };
// Fail2ban ne doit pas voir les échecs d'auth dus au dual-boot : si l'OS courant de .224
// est connu, on sonde D'ABORD le compte qui existe sur cet OS (sinon chaque rafraîchissement
// de 60 s génère un « Invalid user » qui finit par bannir le serveur — vu le 17/12/2026).
function gabrielTargetsOrdered() {
  const os = (GABRIEL_SEL.target && GABRIEL_SEL.target.os) || (pcCache.gabriel && pcCache.gabriel.os) || null;
  if (!os) return REMOTE.GABRIEL_TARGETS;
  return REMOTE.GABRIEL_TARGETS.filter((t) => t.os === os).concat(REMOTE.GABRIEL_TARGETS.filter((t) => t.os !== os));
}

function resolveGabrielTarget(force) {
  const now = Date.now();
  if (!force && GABRIEL_SEL.target && (now - GABRIEL_SEL.ts) < 60000) return GABRIEL_SEL.target;
  for (const t of gabrielTargetsOrdered()) {
    try {
      const out = execSync(REMOTE.sshTarget(t.user) + ' "echo ' + REMOTE.OS_MARKER + '"', { timeout: 9000 }).toString();
      if (out.indexOf(REMOTE.OS_MARKER) !== -1) {
        GABRIEL_SEL.target = Object.assign({ ssh: REMOTE.sshTarget(t.user) }, t);
        GABRIEL_SEL.ts = now;
        return GABRIEL_SEL.target;
      }
    } catch (e) { /* compte absent sur cet OS : on essaie le suivant */ }
  }
  GABRIEL_SEL.target = null;
  GABRIEL_SEL.ts = now;
  return null;
}

// Exécute un script PowerShell sur .224 via STDIN (`-Command -`) : aucun
// échappement de quotes à travers ssh/bash, donc aucun risque de casse.
function runGabrielPs(script, timeoutMs) {
  const t = resolveGabrielTarget();
  if (!t) throw new Error('SSH injoignable sur 192.168.3.224 (ni Gabriel@ ni gab@)');
  if (t.os !== 'windows') throw new Error('PC .224 sous Pop OS — commande Windows impossible');
  return execSync(REMOTE.sshTarget(t.user) + ' powershell -NoProfile -ExecutionPolicy Bypass -Command -',
    { input: script, timeout: timeoutMs || 30000 }).toString();
}

// Vrai si la machine .224 répond, QUEL QUE SOIT l'OS (boot, arrêt soft…).
function gabrielReachable(force) {
  return !!resolveGabrielTarget(force);
}

// /health répond 200 quand le modèle est chargé, 503 pendant le chargement
function sshLlmReady(ssh) {
  try {
    const out = execSync(ssh + " 'curl -s -m 4 -o /dev/null -w %{http_code} http://127.0.0.1:8080/health'", { timeout: 20000 }).toString().trim();
    return out.indexOf('200') !== -1;
  } catch (e) { return false; }
}

// ─── Basalt : pilotage + confirmation honnête ───────────────────────────────
// Les boutons « Lancer/Arrêter Basalt » ne se contentent pas d'un code retour :
//   · démarrage → on sonde /v1/models jusqu'à un 200 ET on lit /props pour être
//     sûr que le moteur qui répond est Basalt (build_info « basalt x.y ») ;
//   · arrêt → on sonde le PORT jusqu'à ce qu'il soit fermé (TCP), pas un log.
// Un « OK » de script ne vaut jamais une preuve.
// ⚠️ nginx devant dashboard.lan coupe une réponse muette à 60 s (proxy_read_timeout) :
// la confirmation en ligne reste donc SOUS cette limite, et au-delà on répond
// « en cours de démarrage » (la carte se rafraîchit toute seule toutes les 3 s).
const BASALT_START_WAIT_MS = 40000;   // pack 2-3 Go sur nvme + init CUDA (SSH + PS ~5-10 s en plus, < 60 s nginx)
const BASALT_STOP_WAIT_MS = 35000;    // stop-basalt.bat attend 6 s + libération VRAM

// /props brut du .224 (null si muet) : porte build_info (moteur) et model_path.
function probeProps224(timeoutMs) {
  return new Promise((resolve) => {
    httpGetJson(LLM224_HOST, LLM224_PORT, '/props', timeoutMs || 2000, (err, data) => {
      if (err || !data || typeof data !== 'object' || Array.isArray(data)) return resolve(null);
      resolve(data);
    });
  });
}

// Port réellement ouvert ? Connexion TCP nue : indépendante du HTTP, donc un
// moteur qui charge (et ne répond pas encore) compte comme « port ouvert ».
function tcpPortOpen(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const net = require('net');
    const sock = new net.Socket();
    let done = false;
    const fin = (v) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch (e) { /* déjà fermé */ }
      resolve(v);
    };
    sock.setTimeout(timeoutMs || 1500);
    sock.once('connect', () => fin(true));
    sock.once('timeout', () => fin(false));
    sock.once('error', () => fin(false));
    try { sock.connect(port, host); } catch (e) { fin(false); }
  });
}

// Moteur + modèle vus par /props (null si le serveur ne répond pas).
async function basaltProbeEngine() {
  const props = await probeProps224(2500);
  if (!props) return null;
  return {
    props: props,
    engine: occDetectEngine(props.build_info, null),
    model: occPickModelName(props, null),
    build_info: props.build_info || null,
  };
}

// Attend /v1/models (200) puis confirme le moteur. Retourne le payload du bouton.
// ⚠️ Course réelle : `start-basalt.bat` arrête Strata AVANT de démarrer Basalt.
// Pendant ce temps le port répond encore avec l'ANCIEN moteur — ce n'est pas un
// échec (on continue d'attendre) mais ce n'est pas non plus un succès. Seul un
// moteur non-Basalt encore en place à la FIN du délai est une erreur.
async function waitBasaltUp(maxMs) {
  const deadline = Date.now() + (maxMs || BASALT_START_WAIT_MS);
  let lastOther = null;
  let lastErr = null;
  while (Date.now() < deadline) {
    const models = await occJson(LLM224_HOST, LLM224_PORT, '/v1/models');
    if (models.ok) {
      const seen = await basaltProbeEngine();
      if (seen && seen.engine === 'basalt') {
        return {
          ok: true, state: 'running', engine: 'basalt', model: seen.model || null,
          result: 'Basalt repond sur 192.168.3.224:8080' + (seen.model ? ' (' + seen.model + ')' : '') +
            ' — port et modele confirmes' + (seen.build_info ? ' [' + seen.build_info + ']' : ''),
        };
      }
      lastOther = seen ? (seen.engine || 'inconnu') : 'inconnu';
      lastErr = null;
    } else {
      lastErr = models.error;
    }
    await sleepMs(3000);
  }
  // Délai écoulé : preuve fraîche par les processus (le pack peut mettre 1-3 min).
  const proc = await probeProcNow('gabriel');
  if (proc && proc.engine === 'basalt') {
    return {
      ok: true, state: 'starting', engine: 'basalt', model: proc.model || null,
      result: 'Basalt demarre (processus vivant' + (proc.model ? ', pack ' + proc.model : '') +
        '), modele en cours de chargement — l etat se rafraichit tout seul',
    };
  }
  if (lastOther) {
    return {
      ok: false, state: 'running', engine: lastOther,
      error: 'Le port 8080 repond encore avec ' + lastOther + ' (pas Basalt) — Basalt n a pas pris la main.',
    };
  }
  return {
    ok: false, state: 'unknown',
    error: 'Basalt ne repond pas encore : port 8080 muet et aucun processus basalt sur 192.168.3.224' +
      (lastErr ? ' (' + String(lastErr).slice(0, 100) + ')' : '') +
      ' — verifier C:\\llm\\basalt-run\\basalt-console.log (Windows) ou /tmp/basalt-8080.log (Pop OS).',
  };
}

// Attend la FERMETURE du port (preuve d'arrêt). maxMs borné : un moteur qui ne
// meurt pas doit être signalé, jamais annoncé « arrêté ».
async function waitBasaltDown(maxMs) {
  const deadline = Date.now() + (maxMs || BASALT_STOP_WAIT_MS);
  while (Date.now() < deadline) {
    if (!(await tcpPortOpen(LLM224_HOST, LLM224_PORT, 1500))) {
      return { ok: true, state: 'stopped', result: 'Basalt arrete — le port 8080 est ferme sur 192.168.3.224' };
    }
    await sleepMs(2500);
  }
  const seen = await basaltProbeEngine();
  return {
    ok: false, state: 'running', engine: seen ? (seen.engine || 'inconnu') : null,
    error: 'Le port 8080 repond encore sur 192.168.3.224' +
      (seen && seen.engine ? ' (moteur ' + seen.engine + ')' : '') + ' — arret NON confirme.',
  };
}

// Lance Basalt sur le .224, selon l'OS réel (Windows : .bat détaché ; Pop OS :
// setsid nohup du lanceur). Ne fait rien si Basalt sert déjà.
async function startBasaltOnPc() {
  const t = resolveGabrielTarget(true);
  if (!t) {
    return { ok: false, error: 'SSH injoignable sur 192.168.3.224 (ni Gabriel@ ni gab@) — PC eteint, ou sshd absent sur cet OS.' };
  }
  const pre = await basaltProbeEngine();
  if (pre && pre.engine === 'basalt') {
    return { ok: true, state: 'running', engine: 'basalt', model: pre.model || null,
      result: 'Basalt deja en service sur :8080 — rien a relancer' };
  }
  if (t.os === 'windows') {
    let out = '';
    try {
      out = runGabrielPs(REMOTE.windowsDetachedScript(REMOTE.WIN_BASALT_START), 30000);
    } catch (e) {
      return { ok: false, error: 'Demarrage Basalt Windows : ' + String(e.message || e).split('\n')[0].slice(0, 160) };
    }
    const launched = REMOTE.windowsDetachedResult('start-basalt.bat', out);
    if (!launched.ok) return launched;
  } else {
    try {
      spawnDetached(t.ssh + ' ' + occShellQuote(REMOTE.linuxBasaltStartCmd()));
    } catch (e) {
      return { ok: false, error: 'Demarrage Basalt Pop OS : ' + String(e.message || e).slice(0, 160) };
    }
  }
  // Fenêtre de démarrage : la carte affiche « en cours » au lieu de « arrêté »
  // tant que le port ne répond pas (le pack met 1-3 min à charger).
  startLlama224Window(BASALT_START_WAIT_MS + 120000);
  const up = await waitBasaltUp(BASALT_START_WAIT_MS);
  if (up.state === 'running' && up.ok) clearLlama224Window();
  return up;
}

// Arrête Basalt (et seulement Basalt) selon l'OS, puis vérifie que le port ferme.
async function stopBasaltOnPc() {
  const t = resolveGabrielTarget(true);
  if (!t) {
    return { ok: false, state: 'unknown', error: 'SSH injoignable sur 192.168.3.224 (ni Gabriel@ ni gab@) — arret NON confirme.' };
  }
  const before = await basaltProbeEngine();
  if (t.os === 'windows') {
    let out = '';
    try {
      out = runGabrielPs(REMOTE.windowsDetachedScript(REMOTE.WIN_BASALT_STOP), 30000);
    } catch (e) {
      return { ok: false, state: 'unknown', error: 'Arret Basalt Windows : ' + String(e.message || e).split('\n')[0].slice(0, 160) };
    }
    const launched = REMOTE.windowsDetachedResult('stop-basalt.bat', out);
    if (!launched.ok) return launched;
  } else {
    try {
      execSync(t.ssh + ' ' + occShellQuote(REMOTE.linuxBasaltStopCmd()), { timeout: 30000 });
    } catch (e) {
      // Le script d'arrêt peut sortir en 1 (pkill sans process) : la preuve reste
      // la sonde de port, juste après.
    }
  }
  clearLlama224Window();
  const down = await waitBasaltDown(BASALT_STOP_WAIT_MS);
  if (down.ok) {
    delete OCC.procs.gabriel;
    OCC.procTs.gabriel = 0;
    OCC.cacheTs = 0;   // la carte doit relire tout de suite, pas dans 1 s
  }
  if (down.ok && before && before.engine && before.engine !== 'basalt') {
    down.result += ' (le moteur qui servait etait ' + before.engine + ')';
  }
  return down;
}

async function runBootJob(pc) {
  const job = bootJobs[pc];
  const t = BOOT_TARGETS[pc];
  try {
    // 1. Prise
    job.phase = 'plug';
    const entityId = getPlugEntity(pc);
    if (!entityId) {
      bootStep(job, 'Pas de prise HA pour ce PC');
    } else {
      let st = null;
      try { st = await haSwitchState(entityId); } catch (e) { bootStep(job, 'Etat prise illisible : ' + e.message); }
      // « Prise ON » ne prouve RIEN sur l'état du PC. Deux cas mesurés sur Louis le
      // 04/12/2026 : (a) la prise a été rallumée par une tentative précédente, la machine
      // est restée éteinte ; (b) l'arrêt vient de couper la prise et le boot la rallume
      // 4 s plus tard — l'alim garde sa charge et ne repart pas. Dans les deux cas le job
      // attendait 5 min devant un PC à 0 W. Donc : on allume, on LIT la consommation, et
      // si le PC ne tire rien et ne répond pas en SSH, on fait un vrai cycle OFF 25 s → ON.
      if (st !== 'on') {
        await haSwitchOn(entityId);
        bootStep(job, 'Prise allumée — attente du courant');
      }
      const aliveNow = () => ((pc === 'gabriel') ? gabrielReachable() : sshReachable(t.ssh));
      let w = await haPlugPowerW(pc);
      let drew = false;
      for (let i = 0; i < 8; i++) {          // jusqu'à ~24 s pour voir le courant
        if (w !== null && w >= 10) { drew = true; break; }
        if (aliveNow()) { drew = true; break; }
        await sleepMs(3000);
        w = await haPlugPowerW(pc);
      }
      if (!drew) {
        bootStep(job, 'PC inerte (' + (w === null ? '?' : Math.round(w)) + ' W, SSH muet) — cycle de prise');
        await haSwitchOff(entityId);
        await sleepMs(BOOT_PLUG_OFF_MS);
        await haSwitchOn(entityId);
        bootStep(job, 'Prise cyclée (' + Math.round(BOOT_PLUG_OFF_MS / 1000) + ' s OFF) — attente du courant');
      } else if (st === 'on') {
        bootStep(job, 'Prise déjà ON');
      }
    }

    // 2. Machine debout (SSH)
    job.phase = 'boot';
    const bootDeadline = Date.now() + BOOT_WAIT_MS;
    let up = false;
    let announced = false;
    while (Date.now() < bootDeadline) {
      if (pc === 'gabriel' ? gabrielReachable() : sshReachable(t.ssh)) { up = true; break; }
      if (!announced) { bootStep(job, 'SSH absent — boot en cours'); announced = true; }
      await sleepMs(BOOT_POLL_MS);
    }
    if (!up) {
      throw new Error('Machine injoignable en SSH après ' + Math.round(BOOT_WAIT_MS / 1000) + ' s (' + t.ip +
        ') — PC éteint, mauvais OS au boot, ou sshd indisponible');
    }
    bootStep(job, 'SSH OK à ' + bootElapsedS(job) + ' s');

    // 3. LLM — ne JAMAIS relancer un serveur déjà prêt : /health 200 avant le
    //    lancement prouve que le modèle est chargé. Sans ce test, un appui sur
    //    Boot alors que le LLM tourne déclarait « prêt » en 17 s (le 200 venait
    //    de l ANCIEN process, que le script allait tuer juste après).
    job.phase = 'llm';
    let already = false;
    if (pc === 'gabriel') {
      const info0 = await probeLlama224Async(true);
      already = !!(info0 && info0.health === true);
    } else {
      already = sshLlmReady(t.ssh);
    }
    if (already) {
      // Le LLM qui sert est-il bien celui demandé (select de la carte), et prêt ?
      // Basalt répond /health 200 pendant son chargement : « already » ne suffit pas.
      if (pc === 'gabriel' && job.engine) {
        const st = await gabrielServingState();
        if (!st.serving || !st.loaded || !gabrielEngineMatches(job.engine, st.engine, st.model)) already = false;
      } else if (pc === 'boncoin' && job.engine) {
        // Un autre LLM peut déjà servir : « déjà en marche » ne veut pas dire
        // « celui du select ». On compare l'ID SERVI à l'entrée choisie.
        const curS = await servedModelAt('192.168.3.249', 8080);
        if (!curS || !SKILLORP_LLM_CHOICES[job.engine].match.test(curS)) already = false;
      } else if (pc === 'marie' && job.engine) {
        // Idem : id + moteur (NInfer vs llama.cpp servent le même id sur Marie).
        const curM = await servedModelInfoAt('192.168.3.57', 8080);
        if (!marieServingMatches(MARIE_LLM_CHOICES[job.engine], curM)) already = false;
      }
    }
    if (already) {
      job.ok = true;
      job.phase = 'done';
      bootStep(job, 'LLM déjà en marche sur :8080 — rien à lancer');
      return;
    }
    const mode = (pc === 'gabriel' && job.engine) ? (' ' + GABRIEL_LLM_CHOICES[job.engine].mode)
      : (pc === 'louis' && job.engine) ? (' ' + LOUIS_LLM_CHOICES[job.engine].mode)
      : (pc === 'marie' && job.engine) ? (' ' + MARIE_LLM_CHOICES[job.engine].mode)
      : (pc === 'boncoin' && job.engine) ? (' ' + SKILLORP_LLM_CHOICES[job.engine].mode + ' ' + SKILLORP_LLM_CHOICES[job.engine].profil)
      : '';
    const launchCmd = t.ssh + " 'nohup ~/script/start-default-llm.sh" + mode + " >/tmp/start-default-llm-dashboard.log 2>&1 & echo OK'";
    if (pc === 'gabriel') {
      startLlama224Window(LLM_WAIT_MS);
      spawnDetached(launchCmd);
    } else {
      execSync(launchCmd, { timeout: 20000 });
    }
    bootStep(job, 'Lancement LLM demandé');

    const llmDeadline = Date.now() + LLM_WAIT_MS;
    let ready = false;
    while (Date.now() < llmDeadline) {
      await sleepMs(8000);
      if (pc === 'gabriel') {
        const info = await probeLlama224Async(true);
        ready = !!(info && info.health === true);
      } else {
        ready = sshLlmReady(t.ssh);
      }
      if (ready) break;
    }
    if (!ready) {
      throw new Error('LLM pas prêt après ' + Math.round(LLM_WAIT_MS / 1000) + ' s — voir ' +
        '/tmp/start-default-llm-dashboard.log sur ' + pc);
    }
    job.ok = true;
    job.phase = 'done';
    bootStep(job, 'LLM prêt sur :8080 à ' + bootElapsedS(job) + ' s');
  } catch (e) {
    job.ok = false;
    job.phase = 'error';
    job.error = e.message;
    bootStep(job, 'Échec : ' + e.message);
  } finally {
    job.done = true;
  }
}

app.post('/api/pc-boot', (req, res) => {
  const pc = (req.body || {}).pc;
  if (!BOOT_TARGETS[pc]) return res.status(400).json({ ok: false, error: 'PC inconnu' });
  const running = bootJobs[pc];
  if (running && !running.done) return res.json({ ok: true, already: true, job: bootPublic(running) });
  // engine : le LLM choisi dans le select de la carte (.224, .206, .57, .249)
  const bootEngine = (pc === 'gabriel') ? gabrielLlmChoice((req.body || {}).engine)
    : (pc === 'louis') ? louisLlmChoice((req.body || {}).engine)
    : (pc === 'marie') ? marieLlmChoice((req.body || {}).engine)
    : (pc === 'boncoin') ? skillorpLlmChoice((req.body || {}).engine)
    : null;
  bootJobs[pc] = { pc: pc, engine: bootEngine,
    startedAt: Date.now(), done: false, ok: null, phase: 'plug', error: null, steps: [] };
  runBootJob(pc).catch((e) => {
    bootJobs[pc].done = true; bootJobs[pc].ok = false; bootJobs[pc].phase = 'error'; bootJobs[pc].error = e.message;
  });
  res.json({ ok: true, started: true, job: bootPublic(bootJobs[pc]) });
});

app.get('/api/pc-boot/:pc', (req, res) => {
  res.json(bootPublic(bootJobs[req.params.pc]));
});

// ─── Extinction : kill LLM → poweroff PC → vérifier l'extinction → couper la prise ───
// Image miroir du job Boot : job en mémoire + polling du front (GET /api/pc-shut/:pc),
// un rechargement de page (meta refresh 30 s) ne perd pas l'avancement.
// L'extinction est vérifiée sur DEUX critères avant de couper la prise (jamais de
// coupure brutale sur une machine qui tourne encore) :
//  · SSH ne répond plus (3 échecs consécutifs = 15 s, pour éliminer un blip réseau),
//  · la conso du capteur de puissance de la prise passe sous SHUT_IDLE_W si lisible
//    (un SSH mort peut être un réseau mort ; une conso basse est une preuve physique).
// Si l'un des critères n'est pas atteint à l'échéance → la prise reste ON, on le signale.
const SHUT_OFF_WAIT_MS = 180000;   // 3 min pour une extinction complète
const SHUT_POLL_MS = 5000;         // intervalle de sonde
const SHUT_IDLE_W = 10;            // « éteint » = conso prise < 10 W (veille USB)
const SHUT_STUCK_W = 30;           // SSH mort mais conso > 30 W = extinction en cours/bloquée
const SHUT_SSH_DOWN_NEEDED = 3;    // échecs SSH consécutifs requis sans capteur lisible
const shutJobs = {};

function shutElapsedS(job) { return Math.round((Date.now() - job.startedAt) / 1000); }

function shutStep(job, text) {
  job.steps.push({ s: shutElapsedS(job), text: text });
  if (job.steps.length > 8) job.steps.shift();
}

function shutPublic(job) {
  if (!job) return { ok: true, idle: true, done: true, phase: 'idle', steps: [] };
  return {
    ok: !!job.ok, idle: false, pc: job.pc, phase: job.phase, done: job.done, error: job.error,
    elapsedS: shutElapsedS(job),
    lastStep: job.steps.length ? job.steps[job.steps.length - 1].text : '',
    steps: job.steps,
  };
}

function haSwitchOff(entityId) {
  return axios.post(`${HA_BASE}/api/services/switch/turn_off`, { entity_id: entityId }, { headers: HA_HEADERS, timeout: 5000 });
}

async function haPlugPowerW(name) {
  const id = getPlugPowerEntity(name);
  if (!id) return null;
  try {
    const r = await axios.get(`${HA_BASE}/api/states/${id}`, { headers: HA_HEADERS, timeout: 5000 });
    if (!r.data || r.data.state === 'unknown' || r.data.state === 'unavailable') return null;
    const v = parseFloat(r.data.state);
    return isNaN(v) ? null : v;
  } catch (e) { return null; }
}

async function runShutJob(pc) {
  const job = shutJobs[pc];
  const t = BOOT_TARGETS[pc];
  try {
    // 1. Kill du LLM (si la machine est debout)
    job.phase = 'kill';
    let up = (pc === 'gabriel') ? gabrielReachable(true) : sshReachable(t.ssh);
    if (!up) {
      // SSH muet ≠ PC éteint. Sur la prise on lit la consommation : une machine qui
      // consomme encore est allumée (ou son SSH est cassé) → on REFUSE de couper la prise.
      const w0 = await haPlugPowerW(pc);
      if (w0 !== null && w0 > SHUT_IDLE_W) {
        throw new Error('SSH injoignable sur ' + pc + ' alors que la prise consomme ' + Math.round(w0) + ' W — machine allumee ou SSH casse. Extinction annulee, prise laissee ON.');
      }
      shutStep(job, 'SSH absent + prise sans conso — PC deja eteint, LLM ignore');
    } else {
      // Même logique que le bouton « Kill LLM » (ninfer-serve ET llama-server, arrêt
      // confirmé) : l'ancien pkill llama-server seul laissait NInfer tourner.
      const k = await killLlmOnPc(pc);
      if (!k.ok) {
        throw new Error('LLM toujours actif sur ' + pc + ' — extinction annulee (' + (k.error || k.result || 'arret non confirme') + ')');
      }
      shutStep(job, 'LLM arrete');
    }

    // 2. Extinction du PC
    job.phase = 'off';
    if (up) {
      const poCmd = t.ssh + " '" + (pc === 'louis' ? 'sudo poweroff' : (pc === 'boncoin' ? 'sudo -n shutdown -h now' : 'sudo shutdown -h now')) + "'";
      try {
        execSync(poCmd, { timeout: 30000 });
      } catch (e) {
        // Attendu : la connexion SSH meurt avec la machine (exit 255 / « closed »)
        if (!/255|closed|timed? ?out/i.test(e.message)) throw e;
      }
      shutStep(job, 'Commande d extinction envoyee — attente qu elle meure');
    }

    // 3. Attente d extinction reelle (SSH + conso prise)
    const offDeadline = Date.now() + SHUT_OFF_WAIT_MS;
    let off = false;
    let sshDown = 0;
    while (Date.now() < offDeadline) {
      const stillUp = (pc === 'gabriel') ? gabrielReachable(true) : sshReachable(t.ssh);
      const w = await haPlugPowerW(pc);
      if (stillUp) {
        sshDown = 0;
      } else {
        sshDown++;
        if (w !== null) {
          if (w < SHUT_IDLE_W) { off = true; shutStep(job, 'Extinction confirmee (SSH mort, ' + Math.round(w) + ' W)'); break; }
          if (w > SHUT_STUCK_W) shutStep(job, 'SSH mort mais ' + Math.round(w) + ' W encore — extinction en cours');
        } else if (sshDown >= SHUT_SSH_DOWN_NEEDED) {
          off = true; shutStep(job, 'SSH absent ×' + sshDown + ' (capteur illisible) — considere comme eteint');
          break;
        }
      }
      await sleepMs(SHUT_POLL_MS);
    }
    if (!off) throw new Error('Machine pas confirme eteinte apres ' + Math.round(SHUT_OFF_WAIT_MS / 1000) + ' s — prise LAISSEE ON, verifier ' + pc);

    // 4. Coupure de la prise
    job.phase = 'plug';
    const entityId = getPlugEntity(pc);
    if (!entityId) {
      shutStep(job, 'Pas de prise HA pour ce PC — PC eteint');
    } else {
      let st = null;
      try { st = await haSwitchState(entityId); } catch (e) { shutStep(job, 'Etat prise illisible : ' + e.message); }
      if (st === 'off') {
        shutStep(job, 'Prise deja OFF');
      } else {
        await haSwitchOff(entityId);
        let confirmed = false;
        for (let i = 0; i < 5 && !confirmed; i++) {
          await sleepMs(2000);
          try { if (await haSwitchState(entityId) === 'off') confirmed = true; } catch (e) { /* on retente */ }
        }
        if (!confirmed) throw new Error('Prise : commande OFF envoyee mais etat non confirme — verifier HA');
        shutStep(job, 'Prise OFF — fini');
      }
    }
    job.ok = true;
    job.phase = 'done';
    shutStep(job, 'PC eteint, prise coupee');
  } catch (e) {
    job.ok = false;
    job.phase = 'error';
    job.error = e.message;
    shutStep(job, 'Échec : ' + e.message);
  } finally {
    job.done = true;
  }
}

app.post('/api/pc-shut', (req, res) => {
  const pc = (req.body || {}).pc;
  if (!BOOT_TARGETS[pc]) return res.status(400).json({ ok: false, error: 'PC inconnu' });
  const running = shutJobs[pc];
  if (running && !running.done) return res.json({ ok: true, already: true, job: shutPublic(running) });
  shutJobs[pc] = { pc: pc, startedAt: Date.now(), done: false, ok: null, phase: 'kill', error: null, steps: [] };
  runShutJob(pc).catch((e) => {
    shutJobs[pc].done = true; shutJobs[pc].ok = false; shutJobs[pc].phase = 'error'; shutJobs[pc].error = e.message;
  });
  res.json({ ok: true, started: true, job: shutPublic(shutJobs[pc]) });
});

app.get('/api/pc-shut/:pc', (req, res) => {
  res.json(shutPublic(shutJobs[req.params.pc]));
});

// ─── Sync harnais (P3) : bouton « Sync harnais » du dashboard v2 ─────────────
// Lance le propagateur P2 (sync-harness.py) COTE HOTE : le conteneur v1 n'a pas
// de python3, et le propagateur a besoin des cles SSH + profils Hermes de l'hote
// (FLEET du script = alias ssh de ~/.ssh/config hote). On passe donc par un SSH
// vers le serveur lui-meme (lydstyl@192.168.3.102, prouve depuis le conteneur).
// Sequence : dry-run (diffs + marqueur de scope) puis --apply meme perimetre —
// la verification de fraicheur du script est respectee, pas de --force.
// Job en memoire + polling du front (GET /api/pc-harness-sync/:pc), meme image
// que boot/shut : un rechargement de page ne perd pas l'avancement.
const HARNESS_SYNC_PCS = new Set(['server', 'marie', 'louis', 'gabriel', 'gabriel-win', 'laptop', 'boncoin']);
const HARNESS_SYNC_DIR = '/home/lydstyl/apps/llm-harness-sync';
const HARNESS_SYNC_HOST_CMD = 'ssh -o StrictHostKeyChecking=no -o BatchMode=yes -o ConnectTimeout=8 -i /opt/ssh/id_ed25519 lydstyl@192.168.3.102';
const harnessSyncJobs = {};   // pc -> job en memoire

function harnessSyncElapsedS(job) { return Math.round((Date.now() - job.startedAt) / 1000); }

function harnessSyncStep(job, text) {
  job.steps.push({ s: harnessSyncElapsedS(job), text: text });
  if (job.steps.length > 12) job.steps.shift();
}

function harnessSyncPublic(job) {
  if (!job) return { ok: true, idle: true, done: true, phase: 'idle', steps: [], results: [] };
  return {
    ok: !!job.ok, idle: false, pc: job.pc, phase: job.phase, done: job.done, error: job.error,
    elapsedS: harnessSyncElapsedS(job),
    lastStep: job.steps.length ? job.steps[job.steps.length - 1].text : '',
    steps: job.steps,
    results: job.results || [],
  };
}

// execFile asynchrone (execSync bloquerait tout le server pendant le POST test
// du propagateur — jusqu'a 120 s par cible).
function runCmdAsync(cmd, timeoutMs) {
  return new Promise((resolve) => {
    execFile('sh', ['-c', cmd], { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') }));
  });
}

function parseJobJson(stdout, phase) {
  try { return JSON.parse(stdout); }
  catch { throw new Error(phase + ' : reponse JSON illisible'); }
}

async function runHarnessSyncJob(pcKey, fleetPcs) {
  const job = harnessSyncJobs[pcKey];
  const failures = [];
  try {
    for (const fleetPc of fleetPcs) {
      // 1. dry-run : diffs + marqueur de scope (exige par --apply, fraicheur < 10 min)
      job.phase = 'dry-run';
      harnessSyncStep(job, 'dry-run ' + fleetPc + ' (diffs + marqueur)');
      const dry = await runCmdAsync(
        HARNESS_SYNC_HOST_CMD + ' ' + JSON.stringify('cd ' + HARNESS_SYNC_DIR + ' && python3 sync-harness.py --json --pc ' + fleetPc),
        240000);
      if (dry.err) throw new Error('dry-run echoue : ' + (dry.stderr || dry.err.message).slice(0, 300));
      const dryRes = parseJobJson(dry.stdout, 'dry-run');
      const nChanged = dryRes.filter((r) => r.status === 'CHANGED').length;
      harnessSyncStep(job, 'dry-run : ' + dryRes.length + ' cible(s), ' + nChanged + ' a changer');

      // 2. apply : meme perimetre que le dry-run precedents → verification du script OK
      job.phase = 'apply';
      harnessSyncStep(job, 'apply ' + fleetPc + ' (push SSH + POST de preuve)');
      const ap = await runCmdAsync(
        HARNESS_SYNC_HOST_CMD + ' ' + JSON.stringify('cd ' + HARNESS_SYNC_DIR + ' && python3 sync-harness.py --json --apply --pc ' + fleetPc),
        600000);
      if (ap.err) throw new Error('apply echoue : ' + (ap.stderr || ap.err.message).slice(0, 300));
      const res = parseJobJson(ap.stdout, 'apply');
      job.results = (job.results || []).concat(res);
      for (const r of res) {
        const line = r.pc + '/' + r.harness + ' : ' + r.status + (r.msg ? ' (' + r.msg + ')' : '');
        harnessSyncStep(job, line);
        if (r.status === 'FAILED' || r.status === 'ERROR' || r.status === 'ROLLED_BACK') failures.push(line);
      }
    }
    if (failures.length) throw new Error(failures.length + ' cible(s) en echec : ' + failures.join(' | '));
    job.ok = true;
    job.phase = 'done';
    harnessSyncStep(job, 'sync harnais termine');
  } catch (e) {
    job.ok = false;
    job.phase = 'error';
    job.error = e.message;
    harnessSyncStep(job, 'Echec : ' + e.message);
  } finally {
    job.done = true;
  }
}

app.post('/api/pc-harness-sync', (req, res) => {
  const pc = (req.body || {}).pc || 'all';
  // « serveur » (id v2 de la carte serveur) alias de « server » (id fleet du propagateur)
  const fleetPc = pc === 'serveur' ? 'server' : pc;
  const fleetPcs = pc === 'all' ? [...HARNESS_SYNC_PCS] : [fleetPc];
  if (pc !== 'all' && !HARNESS_SYNC_PCS.has(fleetPc)) {
    return res.status(400).json({ ok: false, error: 'PC inconnu pour le sync harnais' });
  }
  const running = harnessSyncJobs[pc];
  if (running && !running.done) return res.json({ ok: true, already: true, job: harnessSyncPublic(running) });
  harnessSyncJobs[pc] = { pc: pc, startedAt: Date.now(), done: false, ok: null, phase: 'dry-run', error: null, steps: [], results: [] };
  runHarnessSyncJob(pc, fleetPcs).catch((e) => {
    harnessSyncJobs[pc].done = true; harnessSyncJobs[pc].ok = false;
    harnessSyncJobs[pc].phase = 'error'; harnessSyncJobs[pc].error = e.message;
  });
  res.json({ ok: true, started: true, job: harnessSyncPublic(harnessSyncJobs[pc]) });
});

app.get('/api/pc-harness-sync/:pc', (req, res) => {
  res.json(harnessSyncPublic(harnessSyncJobs[req.params.pc]));
});

// ─── P4 rattrapage : etat desire PRET-A-APPLIQUER pour un PC (pull) ──────────
// Un PC eteint pendant une propagation rattrape son retard au rallumage : son
// timer (systemd user 30 min + boot / Planificateur Win) appelle cet endpoint
// via nginx :8085 (tailscale 100.71.25.91:8085 ou LAN). LECTURE SEULE : le
// propagateur --emit-pull calcule l'etat desire + hash, n'ecrit rien.
// Meme mecanique que pc-harness-sync : SSH vers l'hote (le conteneur n'a pas
// de python3 ni des cles SSH des harnais).
app.get('/api/harness-sync/pull/:pc', async (req, res) => {
  const pc = req.params.pc;
  if (!HARNESS_SYNC_PCS.has(pc)) {
    return res.status(400).json({ ok: false, error: 'PC inconnu pour le pull harnais' });
  }
  const r = await runCmdAsync(
    HARNESS_SYNC_HOST_CMD + ' ' + JSON.stringify('cd ' + HARNESS_SYNC_DIR + ' && python3 sync-harness.py --emit-pull ' + pc),
    240000);
  if (r.err) {
    return res.status(502).json({ ok: false, error: ('emit-pull echoue : ' + (r.stderr || r.err.message)).slice(0, 300) });
  }
  try {
    res.json(JSON.parse(r.stdout));
  } catch {
    res.status(502).json({ ok: false, error: 'reponse emit-pull illisible' });
  }
});

// ─── Arrêt soft : chemins qui marchent dans le conteneur Docker ET en local.
// Dans le conteneur, le disque hote est monte en lecture seule sur /host,
// et l'API GTD (portee par le hote, port 3001) est joignable via le gateway bridge.
const POUR_IA_DIR = fs.existsSync('/host/home/lydstyl/.hermes/state/pour-ia')
  ? '/host/home/lydstyl/.hermes/state/pour-ia'
  : '/home/lydstyl/.hermes/state/pour-ia';
const GTD_TOKEN_FILE = fs.existsSync('/host/home/lydstyl/.hermes/secrets/gtd-api-token')
  ? '/host/home/lydstyl/.hermes/secrets/gtd-api-token'
  : '/home/lydstyl/.hermes/secrets/gtd-api-token';
async function gtdFetch(urlPath, options) {
  // Une reponse HTTP (401 inclus) renvoie sans reessayer ; seul un echec reseau
  // fait basculer sur la base suivante.
  const bases = process.env.GTD_API_BASE ? [process.env.GTD_API_BASE] : ['http://172.17.0.1:3001', 'http://localhost:3001'];
  let lastErr = null;
  for (const base of bases) {
    try { return await fetch(base + urlPath, options); }
    catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('API GTD injoignable');
}

// ─── Sondes distantes du LLM (une seule connexion SSH) ──────────────────────
// Le nom du process dépend du MOTEUR (ninfer-serve, llama-server, python serve/server.py) :
// une vérification qui ne regarde que `llama-server` déclare « échec » un NInfer qui démarre.
// On décide donc sur /health (200 = prêt) ET sur la présence d'un des process connus.
// ⚠️ Le motif de `pgrep -f` est envoyé en ARGUMENT de `bash -c` par SSH : il apparaît
// donc dans la ligne de commande du shell qui exécute le test → `pgrep -f serve/server.py`
// se matche LUI-MÊME et `alive()` répond toujours vrai (kill jamais confirmé, start qui
// annonce « chargement » sur un PC où rien ne tourne). D'où les classes [x] : le motif
// reste une regex valide mais son texte littéral ne se matche plus.
const REMOTE_ALIVE_FN = 'alive() { pgrep -x ninfer-serve >/dev/null 2>&1 || pgrep -x llama-server >/dev/null 2>&1 || pgrep -f \'serve/serve[r].py\' >/dev/null 2>&1; }; ';
const REMOTE_HEALTH = 'c=$(curl -s -m2 -o /dev/null -w %{http_code} http://127.0.0.1:8080/health 2>/dev/null); ';

// Retourne READY | LOADING | DOWN (runRemoteCheck, ci-dessous).
function sshWaitLlmReady(ssh) {
  const script = REMOTE_ALIVE_FN
    + 'i=0; while [ $i -lt 15 ]; do ' + REMOTE_HEALTH
    + 'if [ "$c" = 200 ]; then echo READY; exit 0; fi; i=$((i+1)); sleep 1; done; '
    + 'if alive; then echo LOADING; else echo DOWN; fi';
  return runRemoteCheck(ssh, script, 30000);
}

// Lance l'arrêt des DEUX moteurs connus puis attend que le port se taise ET que le
// process disparaisse. Retourne STOPPED | STILL_UP.
function sshKillLlmAndWait(ssh, sig) {
  const k = (sig === 9) ? 'pkill -9 -x ninfer-serve 2>/dev/null; pkill -9 -x llama-server 2>/dev/null; ' : 'pkill -x ninfer-serve 2>/dev/null; pkill -x llama-server 2>/dev/null; ';
  const script = REMOTE_ALIVE_FN + k
    + 'i=0; while [ $i -lt 20 ]; do ' + REMOTE_HEALTH
    + 'if [ "$c" != 200 ] && ! alive; then echo STOPPED; exit 0; fi; i=$((i+1)); sleep 1; done; echo STILL_UP';
  return runRemoteCheck(ssh, script, 40000);
}

function runRemoteCheck(ssh, script, timeoutMs) {
  try {
    return execSync(ssh + " '" + script + "'", { timeout: timeoutMs }).toString().trim();
  } catch (e) {
    // L'échec SSH (auth, timeout) n'est PAS une preuve que le LLM tourne ou pas.
    return 'SSH_ERROR: ' + String(e.message || e).split('\n')[0].slice(0, 160);
  }
}

// ─── Choix du LLM de la carte PC Gabriel (select du dashboard, 10/12/2026) ────
// Trois offres, une seule entrée machine : ~/script/start-default-llm.sh <mode>
//   q4km      (défaut, 15/12/2026) : Qwen4-35B-A3B UD-Q4_K_M, NInfer-all, 2 GPU,
//                                    3 slots x 256k (KV rk4v4) — même config que Marie.
//                                    Alias servi : qwen4-35b-a3b-q4km
//   qwen4                          : Qwen4-35B-A3B UD-Q3_K_XL, llama.cpp 2 GPU,
//                                    1 slot 262144, vision+MTP (rollback mesuré)
//   flashnext                      : Qwen3.8-Flash-Next 177B UD-Q4_K_XL (Basalt), 1 GPU 5080
// Ajouter un LLM = une entrée dans data/llm-registry.json + un <option> dans le select.

// ─── Registre des LLM hors code : data/llm-registry.json ─────────────────────
// Source unique des 4 tables *_LLM_CHOICES (Gabriel, Louis, Marie, SkillORP).
// Ajouter/supprimer/modifier un LLM = éditer le JSON (match = regex en string,
// recompilée en /i ici) puis `docker restart openclaw-dash`. Aucune de ces
// tables n'est codée en dur dans index.js.
const LLM_REGISTRY_FILE = path.join(DATA_DIR, 'llm-registry.json');
const LLM_REGISTRY = JSON.parse(fs.readFileSync(LLM_REGISTRY_FILE, 'utf8'));
for (const pc of Object.values(LLM_REGISTRY.pcs))
  for (const c of Object.values(pc.choices)) c.match = new RegExp(c.match, 'i');
const GABRIEL_LLM_CHOICES = LLM_REGISTRY.pcs.gabriel.choices;

// Normalise la valeur du select : Basalt/Flash-Next → flashnext, Q4_K_M → q4km,
// tout le reste (valeur absente, inconnue) → q4km, le défaut de la machine.
function gabrielLlmChoice(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  if (/glimmer|muse/.test(s)) return 'glimmer';
  if (/basalt|flash[-_ ]?next/.test(s)) return 'flashnext';
  // q4km1 (30/12/2026) : AVANT le test q4km, qui l'attrape sinon (il contient « q4km »).
  if (/q4km1|q4km[-_ ]?1 ?slot|1 ?slot/.test(s)) return 'q4km1';
  if (/q4km|q4_k_m|q4-k-m|ninfer/.test(s)) return 'q4km';
  // « qwen4 » = le rollback llama.cpp (Q3_K_XL). Sans cette ligne il tombait
  // dans le repli q4km : le rollback était INATTEIGNABLE depuis le dashboard.
  if (/qwen4/.test(s)) return 'qwen4';
  return LLM_REGISTRY.pcs.gabriel.default || 'q4km';
}

// Le moteur qui sert réellement sur :8080 correspond-il au LLM demandé ?
// Sert à ne JAMAIS relancer un modèle déjà chargé (ou en cours de chargement),
// et à relancer franchement quand c'est l'autre (c'est tout le sens du select).
// PIÈGE : le q4km (alias qwen4-35b-a3b-q4km) CONTIENT « qwen4 » → un simple
// /qwen4/i ferait passer le Q4_K_M pour du Q3_K_XL et « déjà en service ».
function gabrielEngineMatches(target, engine, model) {
  const e = String(engine || '');
  const m = String(model || '');
  // Glimmer (23/12) : id servi « muse-glimmer-1.5 » — ne contient ni q4km ni
  // qwen4, donc les branches ci-dessous ne peuvent pas le confondre.
  if (target === 'glimmer') return /muse-glimmer|glimmer/i.test(m);
  // q4km1 a un alias dédié (qwen4-35b-a3b-q4km-1slot) : sans ces deux tests,
  // le 1 slot serait pris pour le 2 slots et « déjà en service » à tort.
  if (target === 'q4km1') return /q4km-1slot|q4km.*1 ?slot/i.test(m);
  if (target === 'q4km') return /q4km|q4_k_m/i.test(m) && !/q4km-1slot|q4km.*1 ?slot/i.test(m);
  if (target === 'qwen4') return /qwen4/i.test(m) && !/q4km|q4_k_m/i.test(m);
  // Basalt : service=basalt ; alias modèle « qwen3.8 » (le nom du pack Flash-Next).
  return /basalt/i.test(e) || /flash/i.test(m) || /qwen3[._]?8/i.test(m);
}

// ─── Choix du LLM de la carte PC Louis (.206) — même principe (10/12/2026) ────
// Entrée machine unique : ~/script/start-default-llm.sh <mode> sur le .206.
//   qwen4    (défaut) : Qwen4-35B-A3B UD-Q4_K_XL servi par NInfer-all, 256k, KV rk4v4
//   qwen4max          : même modèle, quantification supérieure, 256k (script dédié)
// Mesures du 10/12/2026 (worker sur .206, llama.cpp b12977 vs NInfer) :
//   défaut   : 96-115 t/s en contexte profond, KV rk4v4 (4 bits)
//   qwen4-max: 86 t/s court, 64 t/s à 35k, 36 t/s à 152k, KV q8_0 (8 bits) — plus
//              fidèle en KV, PLUS LENT en contexte profond. Ce n'est PAS une
//              quantification de poids supérieure : aucun Q5/Q6 de Qwen4 n'est sur
//              le disque (Q5_K_M = 27 Go de plus, impossible avec 31 Go de RAM).
const LOUIS_LLM_CHOICES = LLM_REGISTRY.pcs.louis.choices;

function louisLlmChoice(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  if (/q4km|q4_k_m|q4-k-m/.test(s)) return 'q4km';
  if (/glimmer|muse/.test(s)) return 'glimmer';
  if (/max|q5|hi|kv8/.test(s)) return 'qwen4max';
  if (/qwen4|qkxl/.test(s)) return 'qwen4';
  return 'q4km';
}

// ─── Choix du LLM de la carte PC Marie (.57) — 14/12/2026 ────────────────────
// Entrée machine unique : ~/script/start-default-llm.sh <mode> sur le .57.
//   ninfer   (défaut) : Qwen4-35B-A3B UD-Q3_K_XL 256k via NInfer (pipeline
//                       stage-layers 20,20, KV rk4v4, MTP draft 2, vision) —
//                       146 t/s court, 122 t/s à 108k (mesures du 04/12).
//   qwen4             : MÊME modèle via llama.cpp b12977 (rollback mesuré :
//                       117 t/s court, 77 t/s à 74k, 60 t/s à 142k).
//   qwen              : Qwen3.8-27B UD-Q4_K_XL 256k + MTP + vision (llama.cpp).
//   swift15           : Swift-1.5-Qwen3.8-27B IQ4_XS 256k + MTP + vision
//                       (llama.cpp fork, ~40 t/s — ancien cerveau de Luna).
// PIÈGE : ninfer et qwen4 servent le MÊME id « qwen4-35b-a3b » → impossible de
// les distinguer par /v1/models seul. On lit le moteur dans les en-têtes
// (X-NInfer-Version = NInfer ; sinon llama.cpp) via servedModelInfoAt().
const MARIE_LLM_CHOICES = LLM_REGISTRY.pcs.marie.choices;

function marieLlmChoice(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  if (/iq3|xxs/.test(s)) return 'iq3xxs';
  if (/q4km|q4_k_m|q4-k-m/.test(s)) return 'q4km';
  if (!s || /ninfer/.test(s)) return 'ninfer';
  if (/swift/.test(s)) return 'swift15';
  if (/qwen4|llama/.test(s)) return 'qwen4';
  if (/qwen|27b|vision/.test(s)) return 'qwen';
  return 'ninfer';
}

// ─── Choix du LLM de la carte PC SkillORP (.249) — 10/12/2026 ────────────────
// Entrée machine unique : ~/script/start-default-llm.sh <mode> <profil>.
//   unc     (défaut) : Qwen3.8-27B-Uncensored IQ4_XS, NInfer, 256k  — 27 t/s
//   qwen4-iq3xxs     : Qwen4-35B-A3B GSQ-RCO IQ3_XXS UNCENSORED (17,28 Go,
//                      abliterated) via NInfer-all. 122,6 t/s à 256k ; contexte
//                      vérifié jusqu'à 640k (OOM à 768k). Lanceur : stage-layers
//                      10,30 + kv-capacity explicite, sinon OOM même à 128k.
//   qwen4            : Qwen4-35B-A3B UD-IQ1_S (10,85 Go) via NInfer-ALL (le
//                      NInfer stock refuse la famille Qwen4) + table n-grammes
//                      IQ4_NL (11,5 Go) EN RAM, 256k, KV rk4v4. 131 t/s decode,
//                      3 337 t/s prefill (10/12/2026). Chargement ~3 min.
//                      MTP testé et rejeté : 3,3 t/s en pipeline, 15,7 en single.
//   fast9b           : Ternary-Bonsai-2-9B PQ2_0 + MTP intégrée, llama.cpp
//                      prism fork, 128k — 173 t/s mesurés le 10/12/2026
// Mesures du 10/12/2026 sur le .249 (3060 Ti 8 + 5060 Ti 16, sans P2P) :
//   bonsai 9B : 173,3 t/s decode (MTP acceptance 0,60), chargement 12 s
//   qwen4 IQ1_S : voir le log ~/ninfer/ninfer-qwen4-iq1-256k.log
const SKILLORP_LLM_CHOICES = LLM_REGISTRY.pcs.boncoin.choices;

function skillorpLlmChoice(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  // « glimmer »/« muse » = valeur du select / id servi (alias muse-glimmer-1.5).
  if (/glimmer|muse/.test(s)) return 'glimmer';
  // « qwen4unc » = valeur du select ; « iq3 »/« xxs » = nom de l'artefact servi.
  if (/iq3|xxs|qwen4unc/.test(s) || (/qwen4/.test(s) && /unc/.test(s))) return 'qwen4unc';
  if (/qwen4/.test(s)) return 'qwen4';
  if (/bonsai|9b|fast|rapide/.test(s)) return 'fast9b';
  return 'unc';
}

// ─── Choix LLM par PC, exposés en LECTURE SEULE (dashboard v2 :3039) ─────────
// Source unique : data/llm-registry.json (via LLM_REGISTRY). Les consommateurs
// externes (dashboard v2) ne doivent PAS dupliquer ces listes — elles changent
// souvent (nouveaux modèles). Défauts = « default » du registre par PC.
app.get('/api/pc-llm-choices', (req, res) => {
  const pick = (pc) => {
    const reg = LLM_REGISTRY.pcs[pc];
    return Object.entries(reg.choices).map(([id, c]) => ({
      id,
      label: c.label,
      eta: c.eta || null,
      // true = vision servie par ce choix · false = texte seul · null = non vérifié
      vision: c.vision === true ? true : c.vision === false ? false : null,
      // Contexte par requête ("256k") et nombre de slots servis (ex : "1×256k" sur la carte).
      ctx: typeof c.ctx === 'string' ? c.ctx : null,
      slots: typeof c.slots === 'number' ? c.slots : null,
      // OS qui sait lancer ce choix (02/01/2027) : 'linux' | 'windows' | 'both'.
      // Niveau choix d'abord (PC dual-boot .224), sinon OS du PC entier. null = inconnu.
      os: c.os || (reg.os && reg.os !== 'dual' ? reg.os : null),
      isDefault: id === reg.default,
    }));
  };
  res.json({
    gabriel: pick('gabriel'),
    louis: pick('louis'),
    marie: pick('marie'),
    boncoin: pick('boncoin'),
  });
});

// Id du modèle servi sur un nœud OpenAI-compatible (null si muet).
function servedModelAt(host, port) {
  return new Promise((resolve) => {
    httpGetJson(host, port, '/v1/models', 3000, (err, data) => {
      if (err || !data) return resolve(null);
      const items = data.data || data.models || [];
      const first = Array.isArray(items) ? items[0] : null;
      const id = first && (first.id || first.name);
      resolve(id ? String(id) : null);
    });
  });
}

// Id + MOTEUR réels sur un nœud (null si muet). Le moteur est lu dans les
// en-têtes : NInfer envoie X-NInfer-Version, llama.cpp n'envoie rien (liste
// « models »). Indispensable sur Marie où NInfer et llama.cpp servent tous deux
// le même id « qwen4-35b-a3b » (sinon impossible de basculer de l'un à l'autre).
function servedModelInfoAt(host, port) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    let req = null;
    const timer = setTimeout(() => { if (req) req.destroy(); finish(null); }, 3000);
    try {
      req = require('http').get({ host: host, port: port, path: '/v1/models', method: 'GET' }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => {
          clearTimeout(timer);
          try {
            const data = JSON.parse(body);
            const items = data.data || data.models || [];
            const first = Array.isArray(items) ? items[0] : null;
            const id = first && (first.id || first.name);
            const h = res.headers || {};
            const engine = (h['x-ninfer-version'] || h['x-infer-version']) ? 'ninfer'
              : data.models ? 'llama'
              : /basalt/i.test(String(first && first.owned_by || '')) ? 'basalt'
              : 'llama';
            finish(id ? { id: String(id), engine } : null);
          } catch (e) { finish(null); }
        });
        res.on('error', () => { clearTimeout(timer); finish(null); });
      });
      req.on('error', () => { clearTimeout(timer); finish(null); });
    } catch (e) { clearTimeout(timer); finish(null); }
  });
}

// Le LLM servi correspond-il au choix du select de la carte Marie ?
function marieServingMatches(spec, info) {
  if (!info || !info.id || !spec) return false;
  if (!spec.match.test(info.id)) return false;
  if (spec.engine && info.engine !== spec.engine) return false;
  return true;
}

// ─── Kill LLM sur un PC — logique commune aux actions kill_llm et stop_task_soft.
// Retourne le payload { ok, state?, result?, error? } à renvoyer au client.
async function killLlmOnPc(pc) {
  if (pc === 'gabriel') {
    // .224 : dual-boot → le compte et les commandes dépendent de l'OS.
    const t = resolveGabrielTarget();
    if (!t) {
      return { ok: false, state: 'unknown', error: 'SSH injoignable sur 192.168.3.224 (ni Gabriel@ ni gab@) — arret NON confirme.' };
    }
    if (t.os === 'windows') {
      // Stop-Process ciblé : basalt.exe / strata(.exe) / llama-server.exe, ou
      // python.exe dont la ligne de commande contient serve/server.py. JAMAIS
      // taskkill /IM python.exe (tuerait les autres scripts Python du PC).
      let out = '';
      try {
        out = runGabrielPs(REMOTE.windowsKillScript(8080), 40000);
      } catch (e) {
        return { ok: false, state: 'unknown', error: 'Kill Windows : ' + String(e.message || e).split('\n')[0].slice(0, 160) };
      }
      clearLlama224Window();
      const r = REMOTE.windowsKillResult(out);
      // La sortie du script dit STOPPED, mais on revérifie par HTTP : un port
      // 8080 encore ouvert = un process resté vivant (ou un moteur inconnu).
      if (r.ok) {
        const info = await probeLlama224Async(true);
        if (info && info.health === true) {
          return { ok: false, state: 'running', error: 'Le port 8080 repond encore sur 192.168.3.224 — arret NON confirme.' };
        }
      }
      return r;
    }
    // Pop OS : trois moteurs possibles, un seul sert :8080 — Strata (serve/server.py),
    // llama.cpp (llama-server = Qwen4), Basalt (bin/basalt = Flash-Next). On tue le
    // PROPRIÉTAIRE DU PORT d'abord (ss), puis par nom EXACT : ⛔ jamais 'pkill -f llama'
    // (les chemins des builds nvcc contiennent 'llama.cpp'). Sans `pkill -x basalt`,
    // « Arrêter le LLM » laissait Flash-Next vivant (corrigé le 10/12/2026).
    const stopCmd = t.ssh + " 'for pid in $(ss -lptnH \"sport = :8080\" 2>/dev/null | grep -o \"pid=[0-9]*\" | cut -d= -f2 | sort -u); do kill $pid 2>/dev/null; done"
      + "; ~/script/stop-strata.sh >/tmp/stop-strata-dashboard.log 2>&1"
      + "; pkill -x llama-server 2>/dev/null; pkill -x basalt 2>/dev/null"
      + "; for pid in $(pgrep -f \"bin/basalt\"); do kill $pid 2>/dev/null; done; echo OK'";
    spawnDetached(stopCmd);   // détaché : stop-strata.sh attend la VRAM jusqu'à 60 s
    // Retour HONNÊTE : la commande qui répond OK ne prouve rien. On interroge le port
    // jusqu'à ce qu'il se taise, et on ne dit « Arrêté » que là.
    let last = null;
    for (let i = 0; i < 12; i++) {
      await sleepMs(2000);
      last = await probeLlama224Async(true);
      if (!last || last.health !== true) break;
    }
    clearLlama224Window();
    if (last && last.health === true) {
      return { ok: false, state: 'running', error: 'Le port 8080 repond encore sur 192.168.3.224 (modele ' + (last.model || 'inconnu') + ') — arret NON confirme.' };
    }
    return { ok: true, state: 'stopped', result: 'LLM arrete — 192.168.3.224:8080 ne repond plus' };
  }
  let ssh;
  if (pc === 'marie') {
    ssh = "ssh -o StrictHostKeyChecking=no -i /opt/ssh/id_ed25519_marie gab@192.168.3.57";
  } else if (pc === 'louis') {
    ssh = "ssh -o StrictHostKeyChecking=no -i /opt/ssh/id_ed25519 gab@192.168.3.206";
  } else if (pc === 'boncoin') {
    ssh = "ssh -o StrictHostKeyChecking=no -i /opt/ssh/id_ed25519 gab@192.168.3.249";
  } else {
    ssh = "ssh -o StrictHostKeyChecking=no -i /opt/ssh/id_ed25519 gab@192.168.3.224";
  }
  // Arrêt + confirmation. Les deux moteurs (ninfer-serve / llama-server) sont ciblés :
  // `pkill llama-server` seul laissait NInfer tourner en annonçant « OK ».
  let state = sshKillLlmAndWait(ssh, 15);
  if (state === 'STILL_UP') state = sshKillLlmAndWait(ssh, 9);
  if (state === 'STOPPED') {
    return { ok: true, state: 'stopped', result: 'LLM arrete — le port 8080 ne repond plus sur ' + pc };
  }
  if (state.indexOf('SSH_ERROR') === 0) {
    return { ok: false, state: 'unknown', error: 'Arret NON confirme : SSH injoignable sur ' + pc + ' (' + state.slice(11) + ')' };
  }
  return { ok: false, state: 'running', error: 'Le port 8080 repond encore sur ' + pc + ' apres pkill (ninfer-serve / llama-server) — arret NON confirme.' };
}

// ─── PC Action (POST) — direct SSH to target machine
app.post('/api/pc-action', async (req, res) => {
  try {
    const { pc, action, enabled } = req.body;
    // `engine` = valeur du select « LLM » de la carte PC Gabriel (qwen4 | flashnext).
    const engineChoice = (req.body && req.body.engine) ? String(req.body.engine) : null;
    
    if (action === 'set_auto_kill') {
      // Just toggle a local flag file on the target
      let sshHost, sshUser, sshKey;
      if (pc === 'marie') { sshHost = '192.168.3.57'; sshUser = 'gab'; sshKey = '/opt/ssh/id_ed25519_marie'; }
      else if (pc === 'louis') { sshHost = '192.168.3.206'; sshUser = 'gab'; sshKey = '/opt/ssh/id_ed25519'; }
      else if (pc === 'gabriel') {
        // Windows : pas de /tmp ni de flag auto-kill côté collecteur → on le dit
        // clairement au lieu d'exécuter une commande POSIX qui échoue.
        const gt = resolveGabrielTarget();
        if (gt && gt.os === 'windows') {
          return res.json({ ok: false, error: 'Auto-kill non disponible sous Windows (flag /tmp non supporté) — utiliser le kill manuel' });
        }
        sshHost = '192.168.3.224'; sshUser = 'gab'; sshKey = '/opt/ssh/id_ed25519';
      }
      else if (pc === 'boncoin') { sshHost = '192.168.3.249'; sshUser = 'gab'; sshKey = '/opt/ssh/id_ed25519'; }
      else return res.status(400).json({ ok: false, error: 'PC inconnu' });

      // Le dossier du flag doit correspondre à celui vérifié par le script metrics
      // tournant sur le PC : SkillORP utilise /tmp/skillorp-dashboard (pas « boncoin-dashboard »).
      const actionDir = pc === 'boncoin' ? 'skillorp-dashboard' : `${pc}-dashboard`;
      // Sémantique inversée le 23/12/2026 (défaut Gabriel : auto-kill ACTIVÉ sur
      // tous les PC) : désactiver pose auto_kill_disabled, réactiver le retire.
      // L'ancien flag auto_kill_enabled est nettoyé (plus lu par personne).
      // mkdir -p dans les deux cas : le dossier peut manquer après un reboot.
      // ConnectTimeout : sans lui, un sshd occupé fait pendre execSync jusqu'au
      // timeout et le catch global répond un 500 opaque (vu le 23/12/2026).
      const sshBase = `ssh -o StrictHostKeyChecking=no -o ConnectTimeout=6 ${sshKey ? '-i ' + sshKey + ' ' : ''}${sshUser}@${sshHost}`;
      let cmd;
      if (enabled) {
        cmd = `${sshBase} 'mkdir -p /tmp/${actionDir} && rm -f /tmp/${actionDir}/auto_kill_disabled /tmp/${actionDir}/auto_kill_enabled'`;
      } else {
        cmd = `${sshBase} 'mkdir -p /tmp/${actionDir} && touch /tmp/${actionDir}/auto_kill_disabled'`;
      }
      try {
        execSync(cmd, { timeout: 15000 });
      } catch (e) {
        return res.json({ ok: false, error: 'SSH injoignable sur ' + pc + ' — auto-kill non modifié (' + String(e.message || e).split('\n')[0].slice(0, 80) + ')' });
      }
      // Repli UI (PC injoignable au prochain relevé, Windows, script ancien) :
      // la checkbox suit cet état tant que le script metrics ne remonte rien.
      saveAutoKillState(pc, enabled === true);
      return res.json({ ok: true, enabled: enabled });
    }
    
    if (action === 'kill_llm') {
      return res.json(await killLlmOnPc(pc));
    }
    
    if (action === 'stop_task_soft') {
      // Arrêt soft : 1) récap LLM du travail en cours, 2) tâche GTD de reprise
      // (status Pour IA), 3) kill du LLM. Si 1 ou 2 échouent, le LLM n'est PAS arrêté.
      const pcToAgent = { marie: 'luna', gabriel: 'harry', louis: 'ron', boncoin: 'dobby' };
      const pcToHost = { marie: '192.168.3.57', gabriel: '192.168.3.224', louis: '192.168.3.206', boncoin: '192.168.3.249' };
      const agent = pcToAgent[pc];
      const host = pcToHost[pc];
      if (!agent || !host) return res.status(400).json({ ok: false, error: 'PC inconnu' });

      // Source de vérité : le lock du dispatch Pour IA (tâche en cours sur ce PC)
      const lockPath = path.join(POUR_IA_DIR, agent + '.lock');
      if (!fs.existsSync(lockPath)) {
        return res.json({ ok: false, error: 'Aucune tâche en cours sur ' + pc + ' (pas de lock ' + agent + ') — rien à sauvegarder' });
      }
      let lock;
      try { lock = JSON.parse(fs.readFileSync(lockPath, 'utf8')); }
      catch (e) { return res.json({ ok: false, error: 'Lock illisible : ' + e.message }); }
      let prompt = '';
      try { prompt = fs.readFileSync(path.join(POUR_IA_DIR, agent + '.prompt'), 'utf8').slice(0, 12000); } catch (e) { /* prompt optionnel */ }

      // 1) Récap demandé au LLM lui-même (API OpenAI-compatible :8080).
      // Le contexte est PASSE dans le prompt : llama.cpp est stateless,
      // le LLM ne se souvient pas de la session qui le fait tourner.
      let recap = '';
      try {
        const llmRes = await fetch('http://' + host + ':8080/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          // Borne OBLIGATOIRE : sur un nœud 1 slot, cette requête se met en FILE DERRIÈRE
          // la génération qu'elle doit interrompre. Un décodage sans limite (n_predict = -1,
          // vu sur Louis le 04/12/2026 : 160 k tokens) la bloquait indéfiniment et le bouton
          // ne répondait plus du tout. Au-delà de 150 s on échoue VITE et on le dit.
          signal: AbortSignal.timeout(150000),
          body: JSON.stringify({
            messages: [
              { role: 'system', content: "Tu aides à interrompre proprement la tâche d'un agent LLM. Réponds en français en 3 blocs courts préfixés FAIT: / RESTE: / FICHIERS: — max 120 mots, sans préambule. Base-toi uniquement sur le prompt fourni." },
              { role: 'user', content: 'Tâche en cours : ' + (lock.task_name || 'inconnue') + '\n\nPrompt reçu par l\'agent :\n' + prompt }
            ],
            max_tokens: 500,
            temperature: 0.2
          })
        });
        if (!llmRes.ok) throw new Error('HTTP ' + llmRes.status);
        const llmJson = await llmRes.json();
        recap = (llmJson.choices && llmJson.choices[0] && llmJson.choices[0].message && llmJson.choices[0].message.content) || '';
        if (!recap.trim()) throw new Error('récap vide');
      } catch (e) {
        const cause = (e && e.name === 'TimeoutError')
          ? 'délai de 150 s dépassé — le nœud est saturé par une génération en cours'
          : e.message;
        return res.json({ ok: false, error: 'Récap LLM impossible (' + cause + ') — rien créé, LLM non arrêté. Utiliser « Kill LLM » pour forcer l arrêt.' });
      }

      // 2) Tâche GTD de reprise (status Pour IA = remise en dispatch pour reprendre)
      let gtdToken;
      try { gtdToken = fs.readFileSync(GTD_TOKEN_FILE, 'utf8').trim(); }
      catch (e) { return res.json({ ok: false, error: 'Token GTD illisible (' + e.message + ') — LLM non arrêté' }); }
      const now = new Date().toLocaleString('fr-FR', { timeZone: 'Europe/Paris' });
      const resumeNote = '<p><strong>Arrêt soft</strong> — ' + now + ' — PC ' + pc + ' (agent ' + agent + ')</p><p>Tâche d\'origine : <code>' + (lock.task_id || '?') + '</code> — « ' + (lock.task_name || '?') + ' »</p><h3>🧠 Récap (généré avant kill)</h3><pre>' + recap + '</pre><p>Pour reprendre : remettre cette tâche au status <strong>Pour IA</strong>.</p>';
      let newTask;
      try {
        const gtdRes = await gtdFetch('/api/tasks', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + gtdToken },
          body: JSON.stringify({
            name: '⏸ Reprise : ' + (lock.task_name || 'tâche ' + pc),
            note: resumeNote,
            status: 'pour_ia',
            importance: 100
          })
        });
        if (!gtdRes.ok) throw new Error('HTTP ' + gtdRes.status + ' ' + (await gtdRes.text()).slice(0, 200));
        newTask = await gtdRes.json();
      } catch (e) {
        return res.json({ ok: false, error: 'Création GTD impossible (' + e.message + ') — LLM non arrêté' });
      }

      // 3) Kill du LLM (même logique que kill_llm)
      const kill = await killLlmOnPc(pc);
      if (!kill.ok) {
        return res.json({ ok: true, state: kill.state, warning: 'Tâche de reprise « ' + newTask.name + ' » (' + newTask.id + ') créée MAIS kill LLM en échec : ' + (kill.error || kill.result) });
      }
      return res.json({ ok: true, state: kill.state, result: 'Récap → GTD « ' + newTask.name + ' » (' + newTask.id + ') — LLM arrêté' });
    }
    
    if (action === 'start_basalt' || action === 'stop_basalt') {
      // Boutons dédiés Basalt : uniquement sur le .224 (seule machine où Basalt
      // est installé). L'OS est détecté à chaque clic (dual-boot, même IP).
      if (pc !== 'gabriel') {
        return res.status(400).json({ ok: false, error: 'Basalt n est installe que sur le PC Gabriel (.224)' });
      }
      return res.json(action === 'start_basalt' ? await startBasaltOnPc() : await stopBasaltOnPc());
    }

    if (action === 'start_qwen4') {
      // Bouton « Lancer Qwen4 » (07/12/2026) : Qwen4-35B-A3B UD-Q4_K_XL sur le .224,
      // via llama.cpp-qwen4exp — le lanceur ~/script/start-qwen4-8080.sh arrête le
      // moteur en place (Basalt/Flash-Next) lui-même. Choix du LLM = ce bouton vs
      // « Lancer Basalt » (start-basalt-8080.sh tue llama-server depuis le patch
      // 07/12 pour que le retour Flash Next fonctionne aussi).
      if (pc !== 'gabriel') {
        return res.status(400).json({ ok: false, error: 'Qwen4 n est installe que sur le PC Gabriel (.224)' });
      }
      const gt = resolveGabrielTarget(true);
      if (!gt) {
        return res.json({ ok: false, error: 'SSH injoignable sur 192.168.3.224 (ni Gabriel@ ni gab@) — PC eteint, ou sshd absent sur cet OS.' });
      }
      if (gt.os !== 'linux') {
        return res.json({ ok: false, error: 'Qwen4 n est installe que sur la partition Pop OS du .224 — booter Pop OS, ou utiliser les boutons Basalt sous Windows.' });
      }
      // Deja Qwen4 au service ? Ne jamais relancer par-dessus un modèle chargé.
      try {
        const m = await fetch('http://192.168.3.224:8080/v1/models', { signal: AbortSignal.timeout(2500) });
        if (m.ok) {
          const mj = await m.json();
          const blob = JSON.stringify(mj).slice(0, 3000);
          if (/qwen4/i.test(blob)) {
            const id = String((mj.data && mj.data[0] && mj.data[0].id) || 'qwen4');
            return res.json({ ok: true, state: 'running', result: 'Qwen4 est deja en service sur :8080 (' + id + ') — rien a relancer' });
          }
        }
      } catch (e) { /* pas de serveur qui répond : on lance */ }
      startLlama224Window(240000);
      const launchCmd = gt.ssh + " 'nohup ~/script/start-qwen4-8080.sh >/tmp/start-qwen4-dashboard.log 2>&1 & echo OK'";
      try {
        spawnDetached(launchCmd);
      } catch (e) {
        clearLlama224Window();
        return res.json({ ok: false, error: 'Lancement impossible : ' + e.message });
      }
      return res.json({ ok: true, state: 'starting', result: 'Demarrage Qwen4 lance (arrete Basalt/Flash-Next, charge llama.cpp 2 GPU — ~1-2 min) — la carte suit toute seule' });
    }

    if (action === 'start_llm') {
      if (pc === 'gabriel') {
        // Dual-boot : compte + commandes selon l'OS réel (Gabriel@/Windows,
        // gab@/Pop OS). L'ancien code supposait Linux et échouait sous Windows.
        const gt = resolveGabrielTarget(true);
        if (!gt) {
          return res.json({ ok: false, error: 'SSH injoignable sur 192.168.3.224 (ni Gabriel@ ni gab@) — PC eteint, ou sshd absent sur cet OS.' });
        }
        // LLM choisi dans le select de la carte (10/12/2026). Défaut = qwen4.
        const target = gabrielLlmChoice(engineChoice);
        const spec = GABRIEL_LLM_CHOICES[target];
        // Qui sert déjà ? On ne relance QUE si ce n'est pas le modèle demandé —
        // et jamais pendant son chargement (Basalt = 6 min, le relancer serait rageant).
        const st = await gabrielServingState();
        if (st.serving && gabrielEngineMatches(target, st.engine, st.model)) {
          const who = st.model || st.engine || 'modele inconnu';
          if (!st.loaded) {
            return res.json({ ok: true, state: 'starting', engine: target,
              result: spec.label + ' est en cours de chargement sur :8080 (' + who + ') — la carte suit, rien a relancer' });
          }
          return res.json({ ok: true, state: 'running', engine: target,
            result: spec.label + ' est deja en service sur :8080 (' + who + ') — rien a relancer' });
        }
        const switching = st.serving
          ? ' — arrete le moteur en place (' + (st.model || st.engine || 'inconnu') + ')' : '';
        if (gt.os === 'windows') {
          // Le Q4_K_M NInfer n'existe que sous Pop OS (.224) : un repli silencieux
          // sur Basalt lancerait un autre modèle que celui demandé.
          if (target === 'q4km' || target === 'q4km1') {
            return res.json({ ok: false, error: 'Qwen4 Q4_K_M (NInfer) est installe sous Pop OS sur le .224 — le lancement Windows n existe pas. Demarre Pop OS ou choisis Qwen4/Flash-Next (Windows).' });
          }
          // Les DEUX LLM existent aussi sous Windows (raccourcis du Bureau, relevés le
          // 10/12/2026) : qwen4 → C:\llm\qwen4\start-qwen4.bat (llama-server, alias
          // qwen4-35b-a3b) ; flashnext → C:\llm\basalt-run\start-basalt.bat (alias
          // qwen3.8). Port 8080 exclusif et AUCUN des deux .bat ne tue l'autre moteur
          // → on tue le moteur en place AVANT de lancer, sinon la bascule échoue.
          // Lancement détaché via Win32_Process (le .bat fait `start /MIN`, qui
          // mourrait avec le Job Object de la session SSH).
          const bat = (target === 'qwen4') ? REMOTE.WIN_QWEN4_START : REMOTE.WIN_BASALT_START;
          const batLabel = bat.split('\\').pop();
          try {
            runGabrielPs(REMOTE.windowsKillScript(8080), 45000);
          } catch (e) {
            return res.json({ ok: false, error: 'Arret du moteur en place impossible sous Windows : ' + String(e.message || e).split('\n')[0].slice(0, 160) });
          }
          let out = '';
          try {
            out = runGabrielPs(REMOTE.windowsDetachedScript(bat), 30000);
          } catch (e) {
            return res.json({ ok: false, error: 'Demarrage Windows : ' + String(e.message || e).split('\n')[0].slice(0, 160) });
          }
          const launched = REMOTE.windowsDetachedResult(batLabel, out);
          if (!launched.ok) return res.json(launched);
          startLlama224Window(target === 'qwen4' ? 300000 : 420000);
          let waitOut = '';
          try {
            waitOut = runGabrielPs(REMOTE.windowsWaitScript(8080, 30), 60000);
          } catch (e) {
            return res.json({ ok: true, state: 'starting', engine: target,
              result: launched.result + ' (verification du port impossible : ' + String(e.message || e).split('\n')[0].slice(0, 120) + ')' });
          }
          const w = REMOTE.windowsWaitResult(waitOut);
          if (w.state === 'running') clearLlama224Window();
          return res.json(Object.assign({}, launched, w, { engine: target }));
        }
        // Pop OS : UNE seule entrée machine, ~/script/start-default-llm.sh <mode>.
        // Le script arrête lui-même le moteur en place (port 8080 exclusif) et attend
        // que le modèle réponde — d'où le nohup détaché.
        startLlama224Window(target === 'flashnext' ? 480000 : 300000);
        const launchCmd = gt.ssh + " 'nohup ~/script/start-default-llm.sh " + spec.mode +
          " >/tmp/start-default-llm-dashboard.log 2>&1 & echo OK'";
        try {
          spawnDetached(launchCmd);
        } catch (e) {
          clearLlama224Window();
          return res.json({ ok: false, error: 'Lancement impossible : ' + e.message });
        }
        return res.json({ ok: true, state: 'starting', engine: target,
          result: 'Demarrage ' + spec.label + ' lance' + switching + ' — ' + spec.eta + ' ; l etat se rafraichit tout seul' });
      }
      // ─── PC Louis : select Qwen4 défaut / quantification supérieure ───────
      if (pc === 'louis') {
        const target = louisLlmChoice(engineChoice);
        const spec = LOUIS_LLM_CHOICES[target];
        const sshL = 'ssh -o StrictHostKeyChecking=no -i /opt/ssh/id_ed25519 -o ConnectTimeout=6 gab@192.168.3.206';
        const cur = await servedModelAt('192.168.3.206', 8080);
        if (cur && spec.match.test(cur)) {
          return res.json({ ok: true, state: 'running', engine: target,
            result: spec.label + ' est deja en service sur :8080 (' + cur + ') — rien a relancer' });
        }
        const switching = cur ? ' — arrete le moteur en place (' + cur + ')' : '';
        // Garde-fou : ne JAMAIS lancer un mode absent du script — son `case *)`
        // retomberait sur un autre modèle sans le dire.
        if (spec.mode !== 'qwen4') {
          let known = '';
          try {
            known = execSync(sshL + " 'grep -c \"^  " + spec.mode + ")\" ~/script/start-default-llm.sh'", { timeout: 15000 }).toString().trim();
          } catch (e) { known = '0'; }
          if (String(known) === '0') {
            return res.json({ ok: false, error: 'Le mode « ' + spec.mode + ' » n existe pas encore dans ~/script/start-default-llm.sh sur le .206 — option pas encore installee.' });
          }
        }
        const launchCmd = sshL + " 'nohup ~/script/start-default-llm.sh " + spec.mode +
          " >/tmp/start-default-llm-dashboard.log 2>&1 & echo OK'";
        try {
          execSync(launchCmd, { timeout: 20000 });
        } catch (e) {
          return res.json({ ok: false, error: 'SSH injoignable sur louis (' + String(e.message || e).split('\n')[0].slice(0, 120) + ') — lancement impossible' });
        }
        // Confirmation honnête : /health 200 ne suffit PAS — l'ANCIEN serveur peut
        // encore répondre pendant la bascule. On attend que l'ID SERVI soit celui
        // demandé (15 s max, sinon on répond « en cours » : la carte suit toute seule).
        let now = null;
        for (let i = 0; i < 6; i++) {
          await sleepMs(2500);
          now = await servedModelAt('192.168.3.206', 8080);
          if (now && spec.match.test(now)) break;
        }
        if (now && spec.match.test(now)) {
          return res.json({ ok: true, state: 'running', engine: target,
            result: spec.label + ' en service sur :8080 (' + now + ')' });
        }
        const st = sshWaitLlmReady(sshL);
        // 21/12/2026 (fix) : READY sans /v1/models liste = chargement EN COURS
        // (health 200 mais listing encore 503 pendant le load d'un gros modele) —
        // repondre « starting » au lieu d'une fausse erreur « port 8080 muet ».
        // Le « muet » ne reste que si le process est vraiment mort (DOWN sans now).
        if (st === 'LOADING' || st === 'READY' || (st !== 'SSH_ERROR' && now)) {
          return res.json({ ok: true, state: 'starting', engine: target,
            result: 'Demarrage ' + spec.label + ' lance' + switching + ' — ' + spec.eta + ' (modele pas encore annonce)' });
        }
        if (st.indexOf('SSH_ERROR') === 0) return res.json({ ok: false, error: 'SSH injoignable sur louis (' + st.slice(11) + ')' });
        return res.json({ ok: false, error: "Le LLM n'a pas demarre sur louis (port 8080 muet) — voir /tmp/start-default-llm-dashboard.log sur .206." });
      }

      // ─── PC Marie : select Qwen4 NInfer (défaut) / llama.cpp / Qwen3.8 / Swift-1.5 ──
      if (pc === 'marie') {
        const target = marieLlmChoice(engineChoice);
        const spec = MARIE_LLM_CHOICES[target];
        const sshM = 'ssh -o StrictHostKeyChecking=no -o ConnectTimeout=6 -i /opt/ssh/id_ed25519_marie gab@192.168.3.57';
        const cur = await servedModelInfoAt('192.168.3.57', 8080);
        if (marieServingMatches(spec, cur)) {
          return res.json({ ok: true, state: 'running', engine: target,
            result: spec.label + ' est deja en service sur :8080 (' + cur.engine + ' · ' + cur.id + ') — rien a relancer' });
        }
        const switching = cur
          ? ' — arrete le moteur en place (' + cur.engine + ' · ' + cur.id + ')' : '';
        // Garde-fou : ne JAMAIS lancer un mode absent du script — son `case *)`
        // retomberait sur un autre modèle sans le dire.
        let known = '';
        try {
          known = execSync(sshM + " 'grep -qE \"^  ([a-z0-9|_-]*\\\\|)?" + spec.mode + "(\\)|\\\\|)\" ~/script/start-default-llm.sh && echo 1 || echo 0'", { timeout: 15000 }).toString().trim();
        } catch (e) { known = '0'; }
        if (known !== '1') {
          return res.json({ ok: false, error: 'Le mode « ' + spec.mode + ' » n existe pas dans ~/script/start-default-llm.sh sur le .57 — option pas installee.' });
        }
        const launchCmd = sshM + " 'nohup ~/script/start-default-llm.sh " + spec.mode +
          " >/tmp/start-default-llm-dashboard.log 2>&1 & echo OK'";
        try {
          execSync(launchCmd, { timeout: 20000 });
        } catch (e) {
          return res.json({ ok: false, error: 'SSH injoignable sur marie (' + String(e.message || e).split('\\n')[0].slice(0, 120) + ') — lancement impossible' });
        }
        // Confirmation HONNÊTE : on attend que /v1/models annonce l'id ET le moteur
        // demandés (NInfer ~90-150 s, llama.cpp ~60-90 s). Sinon « en cours » : la
        // carte se rafraîchit toute seule.
        let now = null;
        for (let i = 0; i < 12; i++) {
          await sleepMs(5000);
          now = await servedModelInfoAt('192.168.3.57', 8080);
          if (marieServingMatches(spec, now)) break;
        }
        if (marieServingMatches(spec, now)) {
          return res.json({ ok: true, state: 'running', engine: target,
            result: spec.label + ' en service sur :8080 (' + now.engine + ' · ' + now.id + ')' });
        }
        const st = sshWaitLlmReady(sshM);
        if (st === 'LOADING' || (st !== 'SSH_ERROR' && now)) {
          return res.json({ ok: true, state: 'starting', engine: target,
            result: 'Demarrage ' + spec.label + ' lance' + switching + ' — ' + spec.eta + ' (modele pas encore annonce)' });
        }
        if (st.indexOf('SSH_ERROR') === 0) return res.json({ ok: false, error: 'SSH injoignable sur marie (' + st.slice(11) + ')' });
        return res.json({ ok: false, error: "Le LLM n'a pas demarre sur marie (port 8080 muet) — voir /tmp/start-default-llm-dashboard.log sur .57." });
      }

      // ─── PC SkillORP (.249) : select 3 LLM (Uncensored / Qwen4 IQ1_S / Bonsai 9B) ──
      // Une seule entrée machine : ~/script/start-default-llm.sh <mode> <profil>.
      // Confirmation HONNÊTE : on ne dit « en service » que si l'ID SERVI est celui
      // demandé (NInfer met 90-150 s sur Qwen4, llama.cpp 10-20 s sur le 9B).
      if (pc === 'boncoin') {
        const target = skillorpLlmChoice(engineChoice);
        const spec = SKILLORP_LLM_CHOICES[target];
        const sshS = 'ssh -o StrictHostKeyChecking=no -i /opt/ssh/id_ed25519 -o ConnectTimeout=6 gab@192.168.3.249';
        const short = (m) => String(m || '').split('/').pop();
        const cur = await servedModelAt('192.168.3.249', 8080);
        if (cur && spec.match.test(cur)) {
          return res.json({ ok: true, state: 'running', engine: target,
            result: spec.label + ' est deja en service sur :8080 (' + short(cur) + ') — rien a relancer' });
        }
        const switching = cur ? ' — arrete le moteur en place (' + short(cur) + ')' : '';
        const launchCmd = sshS + " 'nohup ~/script/start-default-llm.sh " + spec.mode + ' ' + spec.profil +
          " >/tmp/start-default-llm-dashboard.log 2>&1 & echo OK'";
        try {
          execSync(launchCmd, { timeout: 20000 });
        } catch (e) {
          return res.json({ ok: false, error: 'SSH injoignable sur skillorp (' + String(e.message || e).split('\n')[0].slice(0, 120) + ') — lancement impossible' });
        }
        let now = null;
        for (let i = 0; i < 12; i++) {
          await sleepMs(5000);
          now = await servedModelAt('192.168.3.249', 8080);
          if (now && spec.match.test(now)) break;
        }
        if (now && spec.match.test(now)) {
          return res.json({ ok: true, state: 'running', engine: target,
            result: spec.label + ' en service sur :8080 (' + short(now) + ')' });
        }
        const st = sshWaitLlmReady(sshS);
        if (st === 'LOADING' || (st !== 'SSH_ERROR' && now)) {
          return res.json({ ok: true, state: 'starting', engine: target,
            result: 'Demarrage ' + spec.label + ' lance' + switching + ' — ' + spec.eta + ' (modele pas encore annonce)' });
        }
        if (st.indexOf('SSH_ERROR') === 0) return res.json({ ok: false, error: 'SSH injoignable sur skillorp (' + st.slice(11) + ')' });
        return res.json({ ok: false, error: "Le LLM n'a pas demarre sur skillorp (port 8080 muet) — voir /tmp/start-default-llm-dashboard.log sur .249." });
      }

      let sshPrefix;
      // Script dans ~/script/ — nohup pour détacher du shell SSH (sinon tué à la fermeture)
      if (pc === 'marie') {
        sshPrefix = "ssh -o StrictHostKeyChecking=no -i /opt/ssh/id_ed25519_marie gab@192.168.3.57";
      } else if (pc === 'louis') {
        sshPrefix = "ssh -o StrictHostKeyChecking=no -i /opt/ssh/id_ed25519 gab@192.168.3.206";
      } else if (pc === 'gabriel') {
        sshPrefix = "ssh -o StrictHostKeyChecking=no -i /opt/ssh/id_ed25519 gab@192.168.3.224";
      } else if (pc === 'boncoin') {
        sshPrefix = "ssh -o StrictHostKeyChecking=no -i /opt/ssh/id_ed25519 gab@192.168.3.249";
      } else {
        return res.status(400).json({ ok: false, error: 'PC inconnu' });
      }
      // Lancement réel (nohup + sortie masquée, code retour non fiable) — on vérifie ensuite
      const launchCmd = sshPrefix + " 'nohup ~/script/start-default-llm.sh >/dev/null 2>&1 & echo OK'";
      try {
        execSync(launchCmd, { timeout: 20000 });
      } catch (e) {
        return res.json({ ok: false, error: 'SSH injoignable sur ' + pc + ' (' + String(e.message || e).split('\n')[0].slice(0, 120) + ') — lancement impossible' });
      }
      // Confirmation honnête, indépendante du moteur : /health 200 = prêt ; process vivant
      // mais pas encore 200 = chargement ; ni l'un ni l'autre = échec.
      // (L'ancien test `pgrep llama-server` déclarait un NInfer « pas démarré ».)
      const st = sshWaitLlmReady(sshPrefix);
      if (st === 'READY') return res.json({ ok: true, state: 'running', result: 'Demarre — /health 200 sur ' + pc + ':8080' });
      if (st === 'LOADING') return res.json({ ok: true, state: 'starting', result: 'Processus LLM lance — modele en chargement (health pas encore 200)' });
      if (st.indexOf('SSH_ERROR') === 0) {
        return res.json({ ok: false, error: 'SSH injoignable sur ' + pc + ' (' + st.slice(11) + ')' });
      }
      return res.json({ ok: false, error: "Le LLM n'a pas demarre sur " + pc + " (ni ninfer-serve ni llama-server, port 8080 muet). Verifier le GPU et ~/script/start-default-llm.sh." });
    }

    if (action === 'shutdown') {
      let cmd;
      if (pc === 'louis') {
        cmd = "ssh -o StrictHostKeyChecking=no -i /opt/ssh/id_ed25519 gab@192.168.3.206 'sudo poweroff; echo OK'";
      } else if (pc === 'marie') {
        cmd = "ssh -o StrictHostKeyChecking=no -i /opt/ssh/id_ed25519_marie gab@192.168.3.57 'sudo shutdown -h now; echo OK'";
      } else if (pc === 'gabriel') {
        // Dual-boot : shutdown.exe sous Windows, sudo shutdown sous Pop OS.
        const gt = resolveGabrielTarget(true);
        if (!gt) return res.json({ ok: false, error: 'SSH injoignable sur 192.168.3.224 (ni Gabriel@ ni gab@)' });
        if (gt.os === 'windows') {
          let out = '';
          try {
            out = runGabrielPs(REMOTE.windowsShutdownScript(), 20000);
          } catch (e) {
            return res.json({ ok: false, error: 'Extinction Windows : ' + String(e.message || e).split('\n')[0].slice(0, 160) });
          }
          return res.json(REMOTE.windowsShutdownResult(out));
        }
        cmd = gt.ssh + " 'sudo shutdown -h now; echo OK'";
      } else if (pc === 'boncoin') {
        cmd = "ssh -o StrictHostKeyChecking=no -i /opt/ssh/id_ed25519 gab@192.168.3.249 'sudo -n shutdown -h now; echo OK'";
      } else return res.status(400).json({ ok: false, error: 'PC inconnu' });
      const result = execSync(cmd, { timeout: 30000 }).toString().trim();
      return res.json({ ok: true, result: result });
    }

    return res.status(400).json({ ok: false, error: 'Action inconnue: ' + action });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ─── Start────────
occLoadCache();
startCreditsCollector();
startPcCache();
// Réchauffe tôt la lecture des processus du .224 (Windows) : au premier chargement
// de la page, la carte doit déjà savoir que Strata tourne même si son port :8080
// ne répond pas encore (chargement long). Lecture seule, non bloquante.
setTimeout(() => occProbeProcAsync('gabriel'), 1500);
app.listen(PORT, () => console.log(`openclaw-dash sur le port ${PORT}`));
