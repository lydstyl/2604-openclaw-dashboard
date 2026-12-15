// Occupation LLM (cartes « Pour IA ») — stats par slot.
// Logique pure (PAS d'I/O) : la sonde HTTP vers les serveurs LLM reste dans index.js.
// Extrait du monolithe index.js — tâche GTD [1/3] Archi (25/11/2026).

// Agrège les slots d'un serveur LLM : nb de slots, slots actifs (is_processing),
// le plus gros n_prompt_tokens (proxy du contexte) et le n_ctx associé.
// `slots` = tableau brut renvoyé par /v1/... (peut contenir des entrées nulles/malformées).
function occSlotsStats(slots) {
  const out = { slots: 0, active: 0, prompt_tokens: null, n_ctx: null, perSlot: [] };
  if (!Array.isArray(slots) || slots.length === 0) return out;
  out.slots = slots.length;
  let best = null;
  slots.forEach((s, i) => {
    if (!s || typeof s !== 'object') return;
    if (s.is_processing === true) out.active += 1;
    const p = (typeof s.n_prompt_tokens === 'number' && s.n_prompt_tokens > 0) ? s.n_prompt_tokens : null;
    if (p !== null) out.perSlot.push({ id: (typeof s.id === 'number') ? s.id : i, p: p });
    if (p !== null && (best === null || p > best.p)) {
      best = { p: p, n: (typeof s.n_ctx === 'number' && s.n_ctx > 0) ? s.n_ctx : null };
    }
  });
  if (best) {
    out.prompt_tokens = best.p;
    out.n_ctx = best.n;
  }
  return out;
}

// ─── Nom de modèle affichable ────────────────────────────────────────────────
// Chaque moteur renseigne /props différemment :
//   llama.cpp : model_alias = CHEMIN COMPLET du .gguf  → afficher le chemin = bruit
//   NInfer    : model_alias = alias lisible, model_path = artefact .ninfer
// Règle : on garde un alias SEULEMENT s'il n'est pas un chemin/artefact de fichier,
// sinon on retombe sur le basename du chemin.
const MODEL_FILE_RE = /\.(gguf|ninfer|basalt|safetensors|ggml|bin|pt|ckpt)$/i;
const MODEL_PATH_RE = /[\\/]/;

function modelBasename(p) {
  if (!p) return null;
  const s = String(p).trim();
  if (!s) return null;
  const seg = s.split(/[\\/]/).filter(Boolean);
  return seg.length ? seg[seg.length - 1] : null;
}

function looksLikeArtifact(v) {
  if (!v) return false;
  const s = String(v).trim();
  return MODEL_PATH_RE.test(s) || MODEL_FILE_RE.test(s);
}

// props = /props brut (null quand la sonde est en cache), healthModel = /health.model
function occPickModelName(props, healthModel) {
  const alias = props && props.model_alias ? String(props.model_alias).trim() : '';
  const mpath = props && props.model_path ? String(props.model_path).trim() : '';
  const hm = healthModel ? String(healthModel).trim() : '';
  // Basalt : model_path = le PACK (.basalt, dont le nom porte la quantification) ;
  // model_alias = un nom libre choisi dans la config (« …-basalt-1gpu ») qui ne dit
  // pas quel pack est chargé. Le pack fait donc foi, jamais l'alias.
  if (mpath && /\.basalt$/i.test(mpath)) return modelBasename(mpath);
  // 1. un alias vraiment lisible (pas un chemin, pas un nom de fichier de modèle)
  for (const cand of [alias, hm]) {
    if (cand && !looksLikeArtifact(cand)) return cand;
  }
  // 2. basename du chemin déclaré, puis des autres sources
  return modelBasename(mpath) || modelBasename(alias) || modelBasename(hm) || (alias || hm || null);
}

// ─── Moteur réellement servi ─────────────────────────────────────────────────
// Détecté sur la machine via build_info (/props), jamais supposé d'après le nom du PC.
// fallback = moteur configuré (celui que le prochain « Boot LLM » démarrera).
function occDetectEngine(buildInfo, fallback) {
  const fb = fallback || null;
  if (!buildInfo || typeof buildInfo !== 'string') return fb;
  const bi = buildInfo.toLowerCase();
  if (bi.indexOf('ninfer') >= 0) return 'ninfer';
  if (bi.indexOf('basalt') >= 0) return 'basalt';
  if (bi.indexOf('strata') >= 0) return 'strata';
  // llama.cpp : « llama.cpp b1234 » ou un build_info « b1234-xxxxxx » / « b1-bed0a85 »
  if (bi.indexOf('llama.cpp') >= 0 || /^b\d+([.-]\w*)?$/.test(bi)) return 'llama';
  return fb;
}

// ─── Moteur à partir d'une ligne de commande (SSH `ps`) ──────────────────────
// Utilisé quand le PC ne répond pas en HTTP mais qu'on peut lire ses processus.
//
// PIÈGE historique : tester un simple `indexOf('basalt')` sur TOUTE la ligne fait
// passer un Strata pour un Basalt dès qu'un chemin ou un argument contient le mot
// (« C:\llm\basalt-run\strata-lowmem.json »). On ne regarde donc que les tokens
// qui désignent le PROGRAMME (exe/script), et dans l'ordre d'exécution — jamais
// les chemins de modèles, packs ou fichiers de config passés en argument.
const PROG_TOKENS_RE = /^(?:python[\d.]*|node|bash|sh|env|ninfer[^\\/]*|strata[^\\/]*|basalt[^\\/]*|llama[^\\/]*|.*\.(?:exe|py|sh|bat|ps1|cmd))$/i;

// Découpe une ligne en tokens en respectant les guillemets (chemins Windows à espaces).
function occCmdTokens(text) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  const s = String(text);
  while ((m = re.exec(s)) !== null) {
    out.push(m[1] !== undefined ? m[1] : (m[2] !== undefined ? m[2] : m[3]));
  }
  return out;
}

// Tokens « programme » : début de la ligne, avant la première option, et dont le
// basename ressemble à un exécutable/script connu (on saute user/pid de `ps`).
function occProgramTokens(tokens) {
  const progs = [];
  for (let i = 0; i < tokens.length && i < 8; i += 1) {
    const t = tokens[i];
    if (!t || t.charAt(0) === '-') break;
    if (/^\d+$/.test(t)) continue;                    // PID
    const base = modelBasename(t) || t;
    if (PROG_TOKENS_RE.test(base)) progs.push(t);
  }
  return progs;
}

// Moteur d'UN token programme : le basename d'abord, puis les répertoires du
// chemin (python …\strata\serve\server.py). Un nom de fichier de config
// (`...basalt-run\strata-lowmem.json`) n'est jamais un token programme.
function occEngineFromToken(tok) {
  const base = modelBasename(tok) || tok;
  if (/^ninfer/i.test(base)) return 'ninfer';
  if (/^strata/i.test(base)) return 'strata';
  if (/^basalt/i.test(base)) return 'basalt';
  if (/^llama-server|^llama\.cpp|^llama$/i.test(base)) return 'llama';
  const segs = String(tok).split(/[\\/]/);
  for (let i = 0; i < segs.length - 1; i += 1) {
    const s = segs[i].toLowerCase();
    if (s.indexOf('ninfer') === 0) return 'ninfer';
    if (s === 'strata' || s === 'basalt') return s;
    if (s === 'llama.cpp') return 'llama';
  }
  return null;
}

function occDetectEngineFromCmdline(text, fallback) {
  const fb = fallback || null;
  if (!text || typeof text !== 'string') return fb;
  const tokens = occCmdTokens(text);
  const progs = occProgramTokens(tokens);
  for (let i = 0; i < progs.length; i += 1) {
    const e = occEngineFromToken(progs[i]);
    if (e) return e;
  }
  // Dernier recours : un binaire connu présent dans la ligne (formats `ps` où
  // l'exécutable n'est pas en tête). On exige un basename exact de binaire.
  for (let i = 0; i < tokens.length; i += 1) {
    const base = modelBasename(tokens[i]) || '';
    if (/^(?:ninfer[^\\/]*|strata[^\\/]*|basalt[^\\/]*|llama-server[^\\/]*|llama\.cpp)$/i.test(base)) {
      const e = occEngineFromToken(tokens[i]);
      if (e) return e;
    }
  }
  return fb;
}

// ─── Nombre de slots à afficher ──────────────────────────────────────────────
// NInfer expose parfois plus d'entrées /slots que la capacité déclarée
// (/props.total_slots) : la capacité déclarée fait foi, mais on n'affiche jamais
// moins que les slots réellement au travail (sinon « 2/1 tâches »).
function occPickSlotCount(declared, fromArray, active) {
  const d = (typeof declared === 'number' && isFinite(declared) && declared > 0) ? Math.floor(declared) : null;
  const a = (typeof fromArray === 'number' && isFinite(fromArray) && fromArray > 0) ? Math.floor(fromArray) : 0;
  const act = (typeof active === 'number' && isFinite(active) && active > 0) ? Math.floor(active) : 0;
  let n = d !== null ? d : a;
  if (act > n) n = act;
  return n;
}

// ─── Quantification ──────────────────────────────────────────────────────────
// llama.cpp expose model_ftype (« Q4_K - Medium ») ; NInfer et Strata ne l'ont pas
// proprement (NInfer : méta composite « bf16+…+gguf_iq4_xs+… »), d'où la déduction
// depuis le nom de l'artefact. Aucun nom de modèle n'est codé en dur.
function occNormalizeQuant(raw) {
  if (!raw) return null;
  let s = String(raw).trim().toUpperCase().replace(/\s+/g, '');
  if (!s || s.indexOf('+') >= 0) return null;          // méta composite NInfer → inutilisable
  const m = s.match(/^(I?Q\d+(?:_K)?)-?(TINY|SMALL|MEDIUM|LARGE|XL)$/);
  if (m) return m[1] + '_' + m[2].charAt(0);           // Q4_K-MEDIUM → Q4_K_M
  s = s.replace(/-/g, '_');
  if (/^(BF16|FP16|F16|FP32|F32|FP8|NVFP4|MXFP4)$/.test(s)) return s;
  if (/^I?Q\d+(?:_[A-Z0-9]+)*$/.test(s)) return s;     // Q4_K_M, Q8_0, IQ4_XS, Q6_K
  return null;
}

function occQuantFromText(txt) {
  if (!txt) return null;
  const t = String(txt).toLowerCase();
  let m = t.match(/(iq\d+x[sml]?)/);                   // iq4xs (artefact NInfer)
  if (m) {
    const k = m[1].match(/^iq(\d)([a-z]+)$/);
    if (k) return 'IQ' + k[1] + '_' + k[2].toUpperCase();
    return m[1].toUpperCase();
  }
  m = t.match(/(iq\d+_[a-z0-9]+)/);                    // iq4_xs
  if (m) return m[1].toUpperCase();
  m = t.match(/(q\d+_k_[a-z0-9]+)/);                   // q4_k_xl, q5_k_m
  if (m) return m[1].toUpperCase();
  m = t.match(/(q\d+_k)/);                             // q6_k
  if (m) return m[1].toUpperCase();
  m = t.match(/(q\d+_\d+)/);                           // q8_0, q4_0
  if (m) return m[1].toUpperCase();
  m = t.match(/(^|[^a-z])(nvfp4|mxfp4)([^a-z]|$)/);   // Blackwell FP4 (poids)
  if (m) return m[2].toUpperCase();
  m = t.match(/(^|[^a-z])(bf16|fp16|f16|fp32|f32|fp8)([^a-z]|$)/);
  if (m) return m[2].toUpperCase();
  return null;
}

// Quantification des POIDS d'un pack Basalt, lue dans son NOM DE FICHIER.
// Deux formes n'existent que dans les packs .basalt :
//   …-UD-Q4_K_XL.basalt    → experts Unsloth Dynamic (préfixe UD-)
//   …-NVFP4-DQ6_K.basalt    → poids NVFP4 + experts dynamiques DQ
// La règle générique les réduirait à Q4_K_XL / Q6_K (perte d'information). On ne
// l'applique QU'AUX fichiers .basalt : les .gguf de Strata (« unsloth-ud-q4_k_xl »)
// gardent leur affichage actuel Q4_K_XL (ne pas changer une carte qui marche).
function occQuantFromBasaltName(name) {
  if (!name) return null;
  const base = modelBasename(String(name));
  if (!base) return null;
  if (!/\.basalt$/i.test(base)) return occQuantFromText(base);
  const t = base.toLowerCase();
  let m = t.match(/(^|[^a-z])(ud-[iq]\d+(?:_[a-z0-9]+)*)/);
  if (m) return m[2].toUpperCase();
  m = t.match(/(^|[^a-z])((?:nvfp4|mxfp4)(?:-dq\d+_[a-z0-9]+)?)/);
  if (m) return m[2].toUpperCase();
  m = t.match(/(^|[^a-z])(dq\d+(?:_[a-z0-9]+)+)/);
  if (m) return m[2].toUpperCase();
  return occQuantFromText(base);
}

// Méta `meta.ftype` de /v1/models (NInfer) : « bf16+fp32+gguf_iq4_xs+gguf_q4_0+
// gguf_q4_k+… ». La quantification des POIDS est le PREMIER token `gguf_<quant>`
// de la liste (les suivants décrivent les couches auxiliaires et le drafter).
// Un ftype simple (« Q4_K_M », « Q4_K - Medium ») reste accepté. Ce champ décrit
// les tenseurs du fichier : il ne porte jamais le cache KV (-ctkd/-ctv/--kv-dtype).
const META_FTYPE_GGUF_RE = /gguf_([a-z0-9]+(?:_[a-z0-9]+)*)/gi;

function occQuantFromMetaFtype(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const simple = occNormalizeQuant(raw);
  if (simple) return simple;
  let m;
  META_FTYPE_GGUF_RE.lastIndex = 0;
  while ((m = META_FTYPE_GGUF_RE.exec(raw)) !== null) {
    const q = occNormalizeQuant(m[1]);
    if (q) return q;
  }
  return null;
}

// props = /props (ou sous-ensemble), name = nom de modèle déjà nettoyé.
// metaFtype = `meta.ftype` de /v1/models (NInfer : /props n'a pas model_ftype).
// Ordre de confiance : model_ftype propre (/props) > meta.ftype (/v1/models) >
// nom de l'artefact / alias / chemin. Rien de trouvé → null (la carte affiche « ? »).
function occPickQuant(props, name, metaFtype) {
  const ft = props && props.model_ftype ? String(props.model_ftype) : '';
  const fromFtype = occNormalizeQuant(ft);
  const fromMeta = occQuantFromMetaFtype(metaFtype);
  // Pack Basalt : le nom du .basalt porte la quant des poids (UD-Q4_K_XL,
  // NVFP4-DQ6_K…), que la règle générique réduirait à Q4_K_XL / Q6_K.
  const basaltPath = [props && props.model_path, name, props && props.model_alias]
    .filter((v) => v && /\.basalt$/i.test(String(v)))[0];
  if (basaltPath) return occQuantFromBasaltName(basaltPath);
  const hay = [name, props && props.model_alias, props && props.model_path]
    .filter(Boolean).map(function (s) { return String(s); }).join(' ');
  // Unsloth dynamic (« UD-Q3_K_XL ») : model_ftype ne décrit que le type
  // DOMINANT du mix (Q3_K - Medium) — le nom du fichier porte la vraie quant,
  // il passe donc avant model_ftype, sinon la carte affiche Q3_K_M pour un Q3_K_XL.
  if (/\bud[-_]/i.test(hay)) {
    const fromName = occQuantFromText(hay);
    if (fromName) return fromName;
  }
  // NInfer Qwen4 : la méta `ftype` commence par la table n-grammes (gguf_iq4_xs) et
  // annoncerait IQ4_XS pour un pack UD-Q4_K_M. Le nom/l'alias/l'artefact (« q4km »)
  // porte la vraie quant des poids → il passe avant la méta.
  if (/(^|[^a-z0-9])q4[_-]?k?m([^a-z0-9]|$)/i.test(hay)) return 'Q4_K_M';
  if (fromFtype) return fromFtype;
  if (fromMeta) return fromMeta;
  return occQuantFromText(hay);
}

// ─── Serveur en cours de chargement ──────────────────────────────────────────
// llama.cpp (et NInfer) répondent 503 + {"error":{"message":"Loading model"}} pendant
// le chargement du modèle : ce n'est PAS « arrêté ». `r` = { ok, data } d'une sonde.
function occIsLoading(r) {
  if (!r || !r.ok || !r.data || typeof r.data !== 'object' || Array.isArray(r.data)) return false;
  const e = r.data.error;
  return !!e && (e.type === 'unavailable_error' || e.code === 503);
}

// ─── Ligne de commande d'un serveur LLM (SSH `ps -eo args`) ─────────────────
// Dernier recours quand AUCUNE sonde HTTP ne répond (port fermé, pare-feu, serveur
// qui charge encore) : la ligne de commande du processus dit le moteur, le modèle,
// la quantification, le contexte et le nombre de slots — quel que soit le nom du
// binaire et quel que soit celui qui l'a lancé. Utilisé pour reconstruire les
// champs de la carte sans jamais supposer l'état à partir du nom du PC.
const ARG_MODEL = /(?:^|\s)(?:-m|--model)(?:=|\s+)(\S+)/;
// Strata : `--pack` = répertoire de packs (nommé d'après le modèle + quant),
// `--native` = le GGUF réellement servi. Basalt : `--model` classique.
const ARG_CTX = /(?:^|\s)(?:-c|-ctx|--ctx-size|--max-context)(?:=|\s+)(\d+)/;
const ARG_PARALLEL = /(?:^|\s)(?:--parallel|-np|--max-concurrent)(?:=|\s+)(\d+)/;
const ARG_PORT = /(?:^|\s)(?:--port|--listen-port)(?:=|\s+)(\d+)/;

// Nom de modèle lisible depuis un chemin : basename, sans le suffixe de shard
// `-00001-of-00004` (un GGUF découpé reste UN modèle).
function occModelName(p) {
  const b = modelBasename(p);
  if (!b) return null;
  return b.replace(/-\d{5}-of-\d{5}(\.\w+)$/i, '$1');
}

// Premier fichier modèle POSITIONNEL (NInfer `.ninfer`, Strata sans --native) :
// on ignore les valeurs d'options (--mmproj, --mtp, --expert-profile…) qui sont
// aussi des chemins de fichiers.
function occPositionalArtifact(tokens) {
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (!t || t.charAt(0) === '-') continue;
    const prev = i > 0 ? tokens[i - 1] : '';
    if (prev.charAt(0) === '-') continue;
    if (/\.(?:gguf|ninfer|safetensors)$/i.test(t)) return occModelName(t);
  }
  return null;
}

// Valeur d'une option (`--flag valeur` ou `--flag=valeur`), null si absente.
function occArgValue(tokens, names) {
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    for (let j = 0; j < names.length; j += 1) {
      const n = names[j];
      if (t === n && i + 1 < tokens.length) return tokens[i + 1];
      if (t.indexOf(n + '=') === 0) return t.slice(n.length + 1).replace(/^["']|["']$/g, '');
    }
  }
  return null;
}

// Note un candidat : on veut le processus qui SERT (--serve, port 8080, un
// modèle), pas un utilitaire (`strata-vision.exe`, llama.cpp d'OpenWhispr sur
// 8221) qui cohabite sur la même machine.
function occProcScore(cand, exeBase) {
  let s = 0;
  if (/(?:^|\s)--serve(?:=|\s|$)/.test(cand.line)) s += 100;
  if (cand.port === 8080) s += 40;
  else if (cand.port) s -= 60;                       // autre port = autre application
  if (cand.model) s += 20;
  if (cand.ctx) s += 10;
  if (cand.quant) s += 5;
  if (cand.engine) s += 5;
  if (/vision/i.test(exeBase)) s -= 80;              // worker multimodal, pas le serveur
  return s;
}

// text = sortie brute d'un listing de processus (1..n lignes, avec ou sans
// user/pid). Toutes les lignes sont analysées puis on retient le meilleur
// candidat — là où l'ancien code prenait la PREMIÈRE ligne reconnue, donc le
// premier utilitaire venu. Retourne { engine, model, quant, ctx, slots, vision,
// kv, port, cmd } ou null si aucun processus ne ressemble à un serveur.
function occParseProc(text, fallbackEngine) {
  if (!text || typeof text !== 'string') return null;
  const lines = text.split(/\r?\n/).map(function (l) { return l.trim(); }).filter(Boolean);
  const cands = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const engine = occDetectEngineFromCmdline(line, null);
    if (!engine) continue;
    const tokens = occCmdTokens(line);
    const progs = occProgramTokens(tokens);
    const exeBase = progs.length ? (modelBasename(progs[0]) || progs[0]) : '';
    const rawModelArg = occArgValue(tokens, ['-m', '--model']) || occArgValue(tokens, ['--native']);
    const packArg = occArgValue(tokens, ['--pack']);
    const rawModel = rawModelArg || null;
    const model = (rawModel ? occModelName(rawModel) : null) || occPositionalArtifact(tokens);
    const quantText = [packArg, rawModel, model].filter(Boolean).join(' ');
    const cm = line.match(ARG_CTX);
    const nm = line.match(ARG_PARALLEL);
    const pm = line.match(ARG_PORT);
    const ctx = cm ? parseInt(cm[1], 10) : null;
    const slots = nm ? parseInt(nm[1], 10) : null;
    const port = pm ? parseInt(pm[1], 10) : null;
    const cand = {
      engine: engine,
      model: model,
      // .basalt : le nom du pack porte la quant (UD-/NVFP4-DQ…) ; sinon règle générique.
      quant: (model ? occQuantFromBasaltName(model) : null) || occQuantFromText(quantText),
      ctx: (ctx && isFinite(ctx) && ctx > 0) ? ctx : null,
      slots: (slots && isFinite(slots) && slots > 0) ? slots : 1,
      // « 1 » est une valeur PAR DÉFAUT, pas une preuve : la config Basalt
      // (`parallel`) doit pouvoir la corriger — cf. occBasaltApply.
      slots_explicit: !!(slots && isFinite(slots) && slots > 0),
      port: (port && isFinite(port) && port > 0) ? port : null,
      vision: /--mmproj(?:\s|=)/.test(line) || /(?:^|\s)--vision(?:\s|=|$)/.test(line),
      // Quantification du cache KV lue sur la MÊME ligne : llama.cpp -ctk/-ctv,
      // NInfer --kv-dtype, Strata --kv. null = pas d'information → « ? ».
      kv: occKvFromText(line),
      line: line,
    };
    cand.score = occProcScore(cand, exeBase);
    cands.push(cand);
  }
  if (!cands.length) return null;
  let best = cands[0];
  for (let i = 1; i < cands.length; i += 1) {
    // strictement supérieur : à score égal, le premier reste (ordre de ps stable)
    if (cands[i].score > best.score) best = cands[i];
  }
  return {
    engine: best.engine || fallbackEngine || null,
    model: best.model,
    quant: best.quant,
    ctx: best.ctx,
    slots: best.slots,
    slots_explicit: best.slots_explicit === true,
    vision: best.vision,
    kv: best.kv,
    port: best.port,
    cmd: best.line,
  };
}

// ─── État honnête d'une carte LLM ───────────────────────────────────────────
// online   : le serveur répond en HTTP.
// starting : un processus serveur vit sur la machine mais le port ne répond pas
//            encore (Strata met plusieurs minutes à charger 262k de contexte) —
//            ce n'est ni « en marche » (aucune preuve HTTP) ni « arrêté ».
// stopped  : machine joignable, AUCUN processus serveur.
// offline  : machine muette.
function occCardState(online, hasServingProc, cardFresh) {
  if (online) return 'online';
  if (hasServingProc) return 'starting';
  return cardFresh ? 'stopped' : 'offline';
}

// ─── Cache KV : quantification des clés/valeurs ─────────────────────────────
// Autodétection, jamais de valeur par défaut inventée :
//   llama.cpp : -ctk/--cache-type-k, -ctv/--cache-type-v (+ -ctkd/-ctvd = drafter)
//   NInfer    : --kv-dtype (rk4v4, q8_0…)
//   Basalt    : champ `kv` de basalt_config.json (remonté par /props quand dispo)
//   Strata    : ce qu'expose sa cmdline/config
// Absent → null (la carte affiche « ? » et n'affirme rien).
const KV_K_RE  = /(?:^|\s)(?:-ctk|--cache-type-k)(?:=|\s+)([A-Za-z0-9_]+)/;
const KV_V_RE  = /(?:^|\s)(?:-ctv|--cache-type-v)(?:=|\s+)([A-Za-z0-9_]+)/;
const KV_DK_RE = /(?:^|\s)(?:-ctkd|--cache-type-k-draft|--draft-cache-type-k)(?:=|\s+)([A-Za-z0-9_]+)/;
const KV_DV_RE = /(?:^|\s)(?:-ctvd|--cache-type-v-draft|--draft-cache-type-v)(?:=|\s+)([A-Za-z0-9_]+)/;
const KV_GEN_RE = /(?:^|\s)(?:--kv-dtype|--kv-cache-dtype|--cache-type-kv)(?:=|\s+)([A-Za-z0-9_]+)/;
// Strata : `--kv int8` (+ `--kv-resident 32768`). Le motif n'attrape pas
// `--kv-resident` (le tiret suivant n'est pas un séparateur accepté).
const KV_STRATA_RE = /(?:^|\s)--kv(?:=|\s+)([A-Za-z0-9_]+)/;

function occKvFromText(text) {
  if (!text || typeof text !== 'string') return null;
  const g = text.match(KV_GEN_RE) || text.match(KV_STRATA_RE);
  const k = text.match(KV_K_RE);
  const v = text.match(KV_V_RE);
  const dk = text.match(KV_DK_RE);
  const dv = text.match(KV_DV_RE);
  if (!g && !k && !v && !dk && !dv) return null;
  return {
    generic: g ? g[1].toLowerCase() : null,
    k: k ? k[1].toLowerCase() : null,
    v: v ? v[1].toLowerCase() : null,
    dk: dk ? dk[1].toLowerCase() : null,
    dv: dv ? dv[1].toLowerCase() : null,
  };
}

// kv brut d'un /props ou d'un config (NInfer --kv-dtype, Basalt `kv`).
function occKvFromGeneric(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  return { generic: s.toLowerCase(), k: null, v: null, dk: null, dv: null };
}

// Libellé affichable : « K q8_0 / V q4_0 » (llama.cpp) ou « rk4v4 » (NInfer).
function occKvLabel(kv) {
  if (!kv) return null;
  if (kv.k || kv.v) {
    return 'K ' + (kv.k || '?') + ' / V ' + (kv.v || '?');
  }
  if (kv.generic) return kv.generic;
  if (kv.dk || kv.dv) return null;   // drafter seul : pas un cache KV principal
  return null;
}

function occKvDraftLabel(kv) {
  if (!kv || (!kv.dk && !kv.dv)) return null;
  return (kv.dk || '?') + '/' + (kv.dv || '?');
}

// Premier candidat exploitable (ordre = confiance). Retourne le kv retenu ou null.
function occKvPick(cands) {
  for (let i = 0; i < (cands || []).length; i += 1) {
    if (occKvLabel(cands[i])) return cands[i];
  }
  return null;
}

// Modèle déclaré par `-m` / `--model` dans une cmdline (basename).
function occCmdlineModel(text) {
  if (!text || typeof text !== 'string') return null;
  const m = text.match(ARG_MODEL);
  if (!m) return null;
  return modelBasename(m[1].replace(/^["']|["']$/g, ''));
}

// Quantification des POIDS depuis la cmdline : UNIQUEMENT sur l'argument du
// modèle — pas sur toute la ligne, où `-ctkd q4_0` ferait croire à du q4_0
// pour les poids.
function occQuantFromCmdline(text) {
  if (!text || typeof text !== 'string') return null;
  const m = occCmdlineModel(text);
  // .basalt : le nom du pack porte la quant (UD-/NVFP4-DQ…), cf. occQuantFromBasaltName.
  const q = m ? occQuantFromBasaltName(m) : null;
  if (q) return q;
  // NInfer : l'artefact est un argument POSITIONNEL (…qwen38-unc-iq4xs.ninfer),
  // il n'y a pas de -m. On lit alors le premier fichier de modèle de la ligne.
  const art = occCmdlineArtifact(text);
  if (art) return occQuantFromText(art);
  // Strata : le pack de poids est décrit par un .json nommé d'après le modèle
  // (strata-unsloth-ud-q4_k_xl.json) — seule source de quantification disponible.
  const cfg = text.match(/(?:^|\s)(\S+\.json)(?:\s|$)/i);
  if (cfg) return occQuantFromText(modelBasename(cfg[1]));
  return null;
}

// Premier fichier de modèle (positionnel) d'une cmdline : NInfer/Strata n'ont pas
// toujours d'option -m explicite.
function occCmdlineArtifact(text) {
  if (!text || typeof text !== 'string') return null;
  const a = text.match(/(?:^|\s)(\S+\.(?:gguf|ninfer|safetensors))(?:\s|$)/i);
  return a ? modelBasename(a[1]) : null;
}

// ─── Config Basalt (basalt_config*.json) ────────────────────────────────────
// Basalt ne porte NI le pack NI le cache KV dans sa ligne de commande : il les lit
// dans le JSON passé à `--config`. Son /props donne model_path/.… mais jamais `kv`.
// Le JSON est la seule source de `kv`, `max-context` et `parallel`.
//
// Forme v2 (basalt 0.6) :
//   { "version": 2, "models": [ { "model": "E:/…/X-UD-Q4_K_XL.basalt", "alias": "…",
//     "gpu": "1", "max-context": 262144, "kv": "int8", "parallel": 1, "vision": 1 } ],
//     "engine": {…}, "server": { "host": "0.0.0.0", "port": 8080 } }
// Tolérance : clés à tirets OU à soulignés, objet plat (une seule config), JSON
// déjà parsé. Un JSON illisible renvoie null — on n'invente jamais une valeur.
const BASALT_CTX_KEYS = ['max-context', 'max_context', 'n_ctx', 'ctx', 'context'];
const BASALT_SLOT_KEYS = ['parallel', 'slots', 'max-concurrent', 'max_concurrent', 'n_parallel'];
const BASALT_KV_KEYS = ['kv', 'kv-dtype', 'kv_dtype', 'kv-cache-dtype', 'cache-type-kv'];

function basaltPosNum(obj, keys) {
  for (let i = 0; i < keys.length; i += 1) {
    const v = obj[keys[i]];
    const n = (typeof v === 'string') ? parseInt(v, 10) : v;
    if (typeof n === 'number' && isFinite(n) && n > 0) return Math.floor(n);
  }
  return null;
}

function occBasaltConfigFields(raw) {
  let j = raw;
  if (typeof raw === 'string') {
    try { j = JSON.parse(raw); } catch (e) { return null; }
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
  const m = (Array.isArray(j.models) && j.models.length && j.models[0] && typeof j.models[0] === 'object')
    ? j.models[0] : j;
  const pack = (typeof m.model === 'string' && m.model) ? m.model
    : ((typeof m.pack === 'string' && m.pack) ? m.pack : null);
  const model = pack ? modelBasename(pack) : null;
  let kv = null;
  for (let i = 0; i < BASALT_KV_KEYS.length; i += 1) {
    const v = m[BASALT_KV_KEYS[i]];
    if (typeof v === 'string' && v.trim()) { kv = v.trim(); break; }
  }
  const srv = (j.server && typeof j.server === 'object') ? j.server : {};
  const port = basaltPosNum(srv, ['port']);
  return {
    pack: pack,
    model: model,
    quant: model ? occQuantFromBasaltName(model) : null,
    kv: kv ? kv.toLowerCase() : null,
    ctx: basaltPosNum(m, BASALT_CTX_KEYS),
    slots: basaltPosNum(m, BASALT_SLOT_KEYS),
    alias: (typeof m.alias === 'string' && m.alias) ? m.alias : null,
    gpu: (m.gpu !== undefined && m.gpu !== null) ? String(m.gpu) : null,
    port: port,
  };
}

// ─── Sortie de sonde de processus : processus + configs Basalt ──────────────
// Une sonde de processus peut renvoyer, après les lignes de processus, des blocs
// `BASALTCFG <json>` (le fichier --config de Basalt). Ce ne sont PAS des lignes
// `ps` : les laisser dans le texte ferait apparaître le pack comme un second
// processus et pourrait faire changer le moteur retenu.
function occSplitProcOutput(text) {
  const configs = [];
  const lines = [];
  String(text || '').split(/\r?\n/).forEach((ln) => {
    const m = ln.match(/^BASALTCFG\s+(.*)$/);
    if (m) { if (m[1].trim()) configs.push(m[1].trim()); }
    else lines.push(ln);
  });
  return { procText: lines.join('\n'), configs: configs };
}

// Complète un relevé de processus (`occParseProc`) avec la config Basalt.
// On ne remplace JAMAIS une valeur lue sur la ligne de commande : la config ne
// fournit que ce que le processus ne dit pas (pack, kv, contexte, slots).
function occBasaltApply(parsed, cfg) {
  if (!parsed || !cfg) return parsed;
  const out = Object.assign({}, parsed);
  if (cfg.pack) out.pack = cfg.pack;
  if (!out.model && cfg.model) out.model = cfg.model;
  if (!out.quant && cfg.quant) out.quant = cfg.quant;
  if (!out.ctx && cfg.ctx) out.ctx = cfg.ctx;
  // slots : 1 par défaut n'est pas une preuve (occParseProc), la config fait foi
  // quand aucune option --parallel/-np n'a été lue.
  if (!out.slots_explicit && cfg.slots) out.slots = cfg.slots;
  if (!out.port && cfg.port) out.port = cfg.port;
  if (!out.kv && cfg.kv) out.kv = occKvFromGeneric(cfg.kv);
  if (cfg.alias) out.alias = cfg.alias;
  return out;
}

// ─── Débit de décodage (t/s) déduit de /slots ────────────────────────────────
// llama.cpp n'expose AUCUN débit dans /slots ni /props (pas de `timings`), et /metrics
// n'existe que si le serveur a été lancé avec `--metrics` (501 sinon — c'est le cas des
// nœuds Louis/Marie). La seule mesure disponible est le compteur `n_decoded` du slot en
// traitement : deux relevés du MÊME `id_task` donnent le débit réel par différence.
//
// `slot` = un élément brut de /slots. Retourne { task, n } (n = tokens déjà décodés
// pour la tâche courante) ou null quand le slot ne génère rien d'exploitable.
function occDecodedOf(slots) {
  if (!Array.isArray(slots)) return null;
  const s = slots.find((x) => x && x.is_processing === true) || slots[0];
  if (!s || typeof s !== 'object') return null;
  const nt = Array.isArray(s.next_token) ? s.next_token[0] : s.next_token;
  const n = (nt && typeof nt === 'object' && typeof nt.n_decoded === 'number') ? nt.n_decoded : null;
  if (n === null || !isFinite(n)) return null;
  const task = (typeof s.id_task === 'number') ? s.id_task : null;
  return { task: task, n: n };
}

// Deux relevés → débit. Ne rend un chiffre que si c'est le MÊME id_task (sinon on
// compare deux tâches), si la fenêtre est courte (sinon le temps d'inactivité entre
// deux sondes est compté comme du calcul et le t/s s'effondre) et si la valeur est
// plausible. `dtMaxMs` par défaut 20 s : au-delà, les deux points ne décrivent plus
// la même génération continue.
function occTpsFromDecoded(prev, next, dtMaxMs) {
  if (!prev || !next) return null;
  if (prev.task === null || next.task === null || prev.task !== next.task) return null;
  const dtMs = next.t - prev.t;
  const dtMax = (typeof dtMaxMs === 'number' && dtMaxMs > 0) ? dtMaxMs : 20000;
  if (!isFinite(dtMs) || dtMs < 500 || dtMs > dtMax) return null;
  const dn = next.n - prev.n;
  if (!isFinite(dn) || dn <= 0) return null;
  const tps = dn / (dtMs / 1000);
  if (!isFinite(tps) || tps <= 0 || tps > 1000) return null;   // >1000 t/s = compteur incohérent
  return Math.round(tps * 10) / 10;
}

module.exports = { occSlotsStats, occPickModelName, occDetectEngine, occPickSlotCount, modelBasename,
  occDecodedOf, occTpsFromDecoded,
  occPickQuant, occNormalizeQuant, occQuantFromText, occQuantFromBasaltName, occQuantFromMetaFtype, occDetectEngineFromCmdline, occIsLoading, occParseProc,
  occCardState, occCmdTokens,
  occKvFromText, occKvFromGeneric, occKvLabel, occKvDraftLabel, occKvPick, occCmdlineModel, occQuantFromCmdline, occCmdlineArtifact,
  occBasaltConfigFields, occBasaltApply, occSplitProcOutput };
