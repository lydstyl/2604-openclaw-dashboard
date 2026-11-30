// lib/pc-llm.js — vérité LLM d'une carte PC, fusionnée avec la sonde d'occupation.
//
// Pourquoi : les collecteurs SSH (skillorp-dashboard, gabriel-dashboard) peuvent
// être en retard, hors service, ou ne pas connaître un moteur (NInfer). La sonde
// HTTP /api/llm-occupancy, elle, interroge directement /props /v1/models /slots
// du serveur : c'est la source la plus fiable. On fusionne donc les deux pour
// que /api/pc-* ne mente jamais sur un LLM qui tourne (« arrêté » alors que
// NInfer sert le modèle — bug carte SkillORP du 30/11/2026).
//
// Logique pure (aucune I/O) : testable sans réseau.

const { occQuantFromCmdline, occKvFromText, occKvLabel, occKvDraftLabel } = require('./occ');

const ENGINE_LABELS = {
  ninfer: 'NInfer',
  basalt: 'Basalt',
  strata: 'Strata',
  llama: 'llama.cpp',
};

function engineLabel(engine) {
  if (!engine) return null;
  return ENGINE_LABELS[String(engine).toLowerCase()] || null;
}

// Champs llm_* que la carte consomme, dérivés d'un nœud /api/llm-occupancy.
// Retourne null si le nœud n'est pas en ligne (aucune donnée fiable à fusionner :
// on garde alors le relevé du collecteur, même « arrêté »).
function occNodeToCardLlm(node) {
  if (!node || node.state !== 'online') return null;
  const slotsTotal = (typeof node.slots === 'number' && node.slots > 0) ? node.slots : 1;
  const active = (typeof node.active === 'number' && node.active > 0) ? node.active : 0;
  return {
    llm_status: 'active',
    llm_engine: engineLabel(node.engine) || node.engine || '',
    llm_model: node.model || '',
    llm_quant: node.quant || '',
    llm_ctx: (typeof node.n_ctx === 'number' && node.n_ctx > 0) ? node.n_ctx : 0,
    llm_slots_total: slotsTotal,
    llm_slots_used: active,
    llm_busy: active > 0 || node.busy === true ? 1 : 0,
  };
}

// Champs llm_* dérivés d'une ligne de commande de serveur (SSH `ps`, cf.
// lib/occ.js occParseProc). Utilisé quand AUCUNE sonde HTTP ne répond : le
// processus vivant est alors la seule preuve que le serveur tourne — et il
// porte le modèle, la quantification, le contexte et les slots.
function procToCardLlm(proc) {
  if (!proc || (!proc.engine && !proc.model)) return null;
  return {
    llm_status: 'active',
    llm_engine: engineLabel(proc.engine) || proc.engine || '',
    llm_model: proc.model || '',
    llm_quant: proc.quant || '',
    llm_kv: occKvLabel(proc.kv) || '?',
    llm_kv_draft: occKvDraftLabel(proc.kv) || null,
    llm_ctx: (typeof proc.ctx === 'number' && proc.ctx > 0) ? proc.ctx : 0,
    llm_slots_total: (typeof proc.slots === 'number' && proc.slots > 0) ? proc.slots : 1,
    llm_slots_used: 0,
    llm_busy: 0,
    llm_source: 'process',
    // La ligne de commande du processus VIVANT est aussi la vérité affichée :
    // le collecteur peut décrire un lancement précédent (faux « basalt-run »).
    llm_cmd: proc.cmd || undefined,
  };
}

// Première valeur réellement informative (on ignore '', null et le « ? » de
// remplacement : une source qui ne sait pas ne doit pas masquer celle qui sait).
function firstKnown(vals) {
  for (let i = 0; i < vals.length; i += 1) {
    const v = vals[i];
    if (v && v !== '?') return v;
  }
  return null;
}

// Deux libellés désignent-ils le même moteur ? Sert à décider si un champ du
// collecteur (modèle, quant, KV) peut encore être utilisé : un relevé « Basalt »
// ne doit JAMAIS compléter un processus Strata (mélange de deux lancements).
function sameEngine(a, b) {
  if (!a || !b) return true;
  return String(a).toLowerCase() === String(b).toLowerCase();
}

// Fusionne le relevé du collecteur avec la vérité LLM. Deux sources possibles :
//  - `node` : nœud /api/llm-occupancy (HTTP /props /slots /v1/models) → priorité 1 ;
//  - `proc` : ligne de commande lue en SSH (occParseProc) → priorité 2.
// Sans aucune des deux (serveur muet ET machine muette), on garde le payload du
// collecteur : la carte ne doit jamais inventer un état.
// Dans TOUS les cas, on complète (poids + cache KV) depuis la cmdline quand elle
// est disponible — c'est le seul endroit qui dit `-ctk/-ctv`, `--kv` ou `--kv-dtype`.
// `llm_source` (occupancy | process | collector) permet au front d'afficher l'état
// LLM live même quand les métriques machine, elles, sont figées.
function mergeCardLlm(payload, node, proc) {
  const base = payload || {};
  const fromNode = occNodeToCardLlm(node);
  const derived = fromNode || procToCardLlm(proc);
  const baseKeys = Object.keys(base);
  if (!derived && !baseKeys.length) return base;

  const out = Object.assign({}, base);
  const cmd = (typeof out.llm_cmd === 'string' && out.llm_cmd !== '—') ? out.llm_cmd : '';
  const cmdKv = occKvFromText(cmd);

  if (!derived) {
    // Ni HTTP ni processus : le collecteur reste seul juge, on ne fait que
    // compléter ce qu'il ne sait pas à partir de sa ligne de commande.
    out.llm_quant = firstKnown([base.llm_quant, occQuantFromCmdline(cmd)]) || '?';
    out.llm_kv = firstKnown([base.llm_kv, occKvLabel(cmdKv)]) || '?';
    out.llm_kv_draft = firstKnown([base.llm_kv_draft, occKvDraftLabel(cmdKv)]);
    if (!out.llm_source && out.llm_status === 'active') out.llm_source = 'collector';
    return out;
  }

  // Une source fiable existe : elle prime sur le collecteur. Les champs que
  // cette source ignore peuvent encore venir du collecteur — mais SEULEMENT
  // s'il décrit le même moteur (sinon on garderait le modèle de l'ancien run).
  const keepBase = sameEngine(derived.llm_engine, base.llm_engine);

  out.llm_status = 'active';
  out.llm_engine = firstKnown([derived.llm_engine, base.llm_engine]) || '';
  out.llm_model = firstKnown([derived.llm_model, keepBase ? base.llm_model : null]) || '';
  // La cmdline du collecteur ne peut compléter la quant que si elle décrit le
  // MÊME moteur : sinon la carte Basalt afficherait la quant du Strata précédent.
  out.llm_quant = firstKnown([
    derived.llm_quant,
    proc && proc.quant,
    keepBase ? base.llm_quant : null,
    keepBase ? occQuantFromCmdline(cmd) : null,
  ]) || '?';

  // Quantification du cache KV, autodétectée : nœud (/props) → processus → cmdline.
  out.llm_kv = firstKnown([
    node && node.kv ? node.kv : null,
    proc ? occKvLabel(proc.kv) : null,
    keepBase ? base.llm_kv : null,
    occKvLabel(cmdKv),
  ]) || '?';
  out.llm_kv_draft = firstKnown([
    node && node.kv_draft ? node.kv_draft : null,
    proc ? occKvDraftLabel(proc.kv) : null,
    keepBase ? base.llm_kv_draft : null,
    occKvDraftLabel(cmdKv),
  ]);

  const dctx = (derived.llm_ctx > 0) ? derived.llm_ctx : 0;
  out.llm_ctx = dctx || (keepBase && Number(base.llm_ctx) > 0 ? Number(base.llm_ctx) : 0);
  out.llm_busy = derived.llm_busy;
  out.llm_slots_used = derived.llm_slots_used;
  if (typeof derived.llm_slots_total === 'number' && derived.llm_slots_total > 0) {
    out.llm_slots_total = derived.llm_slots_total;
  }
  out.llm_source = fromNode ? 'occupancy' : 'process';
  if (fromNode) {
    // Le processus peut compléter une sonde HTTP muette sur le KV (Strata --kv).
    if (proc && proc.cmd) out.llm_process_cmd = proc.cmd;
  } else if (proc && proc.cmd) {
    out.llm_cmd = proc.cmd;
  }
  return out;
}

module.exports = { ENGINE_LABELS, engineLabel, occNodeToCardLlm, procToCardLlm, mergeCardLlm };
