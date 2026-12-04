// lib/moteurs.js — page « Moteurs LLM — Docs harnais » (route /moteurs).
//
// Logique pure (aucune I/O) : testable sans réseau, comme le reste de lib/.
// Deux sources de données, fusionnées ici :
//  · `staticNodes` : data/llm-nodes.json — contexte stable (hardware, scripts
//    de lancement, notes, ids de provider) ;
//  · `liveNodes`   : nœuds de la sonde d'occupation (getOccupancy) — moteur,
//    modèle, quant, contexte, état réel, rafraîchis en continu.
//
// Les snippets de config (hermes / dsh / pi) sont GÉNÉRÉS depuis ces données :
// quand le modèle ou le contexte change, la page se met à jour toute seule.
// C'est la « doc auto-maintenue » demandée dans la tâche.

const ENGINE_LABELS = { ninfer: 'NInfer', basalt: 'Basalt', strata: 'Strata', llama: 'llama.cpp' };

function esc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function engineLabel(e) {
  if (!e) return null;
  return ENGINE_LABELS[String(e).toLowerCase()] || String(e);
}

// Modèle + contexte à afficher/générer : la donnée live prime (c'est elle qui
// décrit le serveur réellement en train de servir) ; si le nœud est hors ligne
// on retombe sur les valeurs du JSON (la doc reste utile PC éteint).
function pickModel(node, live) {
  const liveOk = live && live.state !== 'offline' && live.model;
  const model = liveOk ? live.model : (node.fallback_model || '—');
  let ctx = liveOk && typeof live.n_ctx === 'number' && live.n_ctx > 0 ? live.n_ctx : 0;
  if (!ctx) ctx = Number(node.fallback_ctx) > 0 ? Number(node.fallback_ctx) : 262144;
  return { model, ctx, fromLive: !!liveOk };
}

function fmtCtx(n) {
  if (!n) return '—';
  const k = Math.round(n / 1024);
  return n.toLocaleString('fr-FR') + (Number.isInteger(k) ? ' (' + k + 'k)' : '');
}

function endpoint(node) {
  return 'http://' + node.ip + ':' + node.port + '/v1';
}

// ─── Snippets harnais ─────────────────────────────────────────────────────
// Formats validés sur les machines (config hermes réelle de Marie, recette dsh
// du skill dsh-setup, SDK pi-ai partagé). Chaque snippet = un bloc copiable.

function hermesSnippet(node, model, ctx) {
  const pid = node.hermes_provider || (node.id + '-qwen');
  return [
    'providers:',
    '  ' + pid + ':',
    '    api_key: local',
    '    api_mode: chat_completions',
    '    base_url: ' + endpoint(node),
    '    models:',
    '      - id: ' + model,
    '        name: ' + node.label + ' — Qwen3.8',
    '        contextWindow: ' + ctx,
    '        maxTokens: 8192',
    '        input: [text]',
    '',
    'model:',
    '  provider: ' + pid,
    '  default: ' + model,
  ].join('\n');
}

function dshCredentialName(node) {
  return 'PC_' + String(node.id).toUpperCase().replace(/-/g, '_') + '_API_KEY';
}

function dshSnippet(node, model, ctx) {
  const pid = 'pc-' + node.id;
  const cred = dshCredentialName(node);
  return [
    '# ~/.dsh/settings.yaml (hot-reload : rien à redémarrer)',
    'llm-pi-ai:',
    '  providers:',
    '    ' + pid + ':',
    '      displayName: ' + node.label + ' — Qwen3.8',
    '      apiKeyEnv: ' + cred,
    '      api: openai-completions',
    '      baseURL: ' + endpoint(node),
    '      models:',
    '        - id: ' + model,
    '          name: ' + node.label,
    '          contextWindow: ' + ctx,
    '          maxTokens: 32768',
    '',
    '# ~/.dsh/.credentials.yaml (valeur formelle, llama.cpp/NInfer sans clé)',
    cred + ': local',
  ].join('\n');
}

function piSnippet(node, model, ctx) {
  // Même SDK pi-ai que le bloc llm-pi-ai de dsh, en JSON (~/.pi/models.json).
  return JSON.stringify({
    providers: {
      ['pc-' + node.id]: {
        name: node.label,
        api: 'openai-completions',
        baseURL: endpoint(node),
        apiKeyEnv: dshCredentialName(node),
        models: [{ id: model, name: node.label, contextWindow: ctx, maxTokens: 8192 }],
      },
    },
  }, null, 2);
}

// ─── Carte nœud ───────────────────────────────────────────────────────────

const STATE_BADGES = {
  online: '<span class="m-badge m-on">🟢 En ligne</span>',
  starting: '<span class="m-badge m-start">🟡 Démarrage</span>',
  offline: '<span class="m-badge m-off">🔴 Arrêté</span>',
};

function harnessBlock(title, hint, code) {
  return '<details class="m-harness">'
    + '<summary><span class="m-harness-title">' + esc(title) + '</span><button class="m-copy" onclick="mCopy(event, this)" title="Copier">📋</button></summary>'
    + '<div class="m-harness-hint">' + esc(hint) + '</div>'
    + '<pre>' + esc(code) + '</pre>'
    + '</details>';
}

function nodeCard(node, live) {
  const st = (live && STATE_BADGES[live.state]) ? STATE_BADGES[live.state] : STATE_BADGES.offline;
  const pm = pickModel(node, live);
  const eng = engineLabel(live && live.engine) || node.engine;
  const quant = (live && live.quant) || '—';
  const slots = (live && typeof live.slots === 'number' && live.slots > 0) ? live.slots : 1;
  const vision = node.vision ? 'oui' : 'non';
  const srcBadge = pm.fromLive
    ? '<span class="m-src" title="Lu sur le serveur (sonde live)">live</span>'
    : '<span class="m-src m-src-fb" title="PC hors ligne — valeur du data/llm-nodes.json">fallback</span>';

  const rows = [
    ['Moteur', esc(eng)],
    ['Modèle', esc(pm.model) + ' ' + srcBadge],
    ['Quantification', esc(quant)],
    ['Contexte', fmtCtx(pm.ctx)],
    ['Slots', String(slots)],
    ['Vision', vision],
    ['Agent', esc(node.agent || '—')],
    ['Hardware', esc(node.hardware || '—')],
  ];
  const table = rows.map(function (r) {
    return '<tr><th>' + r[0] + '</th><td>' + r[1] + '</td></tr>';
  }).join('');

  const harnesses = '<div class="m-harnesses">'
    + harnessBlock('Hermes (config.yaml)',
      'providers: dans le config.yaml du profil — puis redémarrer la session du profil.',
      hermesSnippet(node, pm.model, pm.ctx))
    + harnessBlock('dsh (~/.dsh/settings.yaml)',
      'bloc llm-pi-ai — hot-reload, rien à redémarrer. + la ligne .credentials.yaml ci-dessous.',
      dshSnippet(node, pm.model, pm.ctx))
    + harnessBlock('pi (~/.pi/models.json)',
      'même SDK pi-ai que dsh, en JSON. Laptop hors ligne : vérifier le chemin réel avant copier-coller.',
      piSnippet(node, pm.model, pm.ctx))
    + '</div>';

  return '<section class="m-card">'
    + '<div class="m-card-head">'
    +   '<span class="m-title">' + esc(node.label) + ' <span class="m-ip">' + esc(node.ip) + '</span></span>'
    +   st
    + '</div>'
    + '<table class="m-table">' + table + '</table>'
    + '<div class="m-sub">Lancement</div>'
    + '<pre>' + esc(node.start || '—') + '</pre>'
    + (node.notes ? '<div class="m-notes">💡 ' + esc(node.notes) + '</div>' : '')
    + '<div class="m-sub">Config harnais — générée depuis l\'état ' + (pm.fromLive ? 'live' : 'du JSON') + '</div>'
    + harnesses
    + '<div class="m-sub">Vérifier que le serveur répond</div>'
    + '<pre>curl -s ' + endpoint(node) + '/models | head -c 400</pre>'
    + '</section>';
}

// ─── Page complète ────────────────────────────────────────────────────────

function renderMoteursPage(ctx) {
  const staticNodes = (ctx && ctx.staticNodes) || [];
  const liveNodes = (ctx && ctx.liveNodes) || [];
  const byId = {};
  liveNodes.forEach(function (n) { if (n && n.id) byId[n.id] = n; });

  const cards = staticNodes.map(function (n) {
    return nodeCard(n, byId[n.id] || null);
  }).join('');

  const ts = ctx && ctx.ts ? ctx.ts : '';
  return '<!DOCTYPE html>\n<html lang="fr">\n<head>\n<meta charset="UTF-8">\n'
    + '<meta name="viewport" content="width=device-width,initial-scale=1">\n'
    + '<meta http-equiv="refresh" content="30">\n'
    + '<title>Moteurs LLM — Docs harnais</title>\n'
    + '<style>\n'
    + '*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}\n'
    + 'body{background:#0a0a0a;color:#e0e0e0;font-family:\'Segoe UI\',system-ui,sans-serif;min-height:100vh;padding:2rem}\n'
    + 'header{display:flex;justify-content:space-between;align-items:center;margin-bottom:1.5rem;flex-wrap:wrap;gap:1rem}\n'
    + 'h1{font-size:1.4rem;color:#fff;letter-spacing:-0.02em}\n'
    + '.subtitle{color:#555;font-size:0.8rem;margin-top:0.2rem}\n'
    + '.m-back{background:#1f2937;color:#fbbf24;padding:0.45rem 0.9rem;border-radius:8px;text-decoration:none;font-size:0.85rem;border:1px solid #2d3748}\n'
    + '.m-back:hover{background:#273244}\n'
    + '.m-banner{background:#101418;border:1px solid #1f2937;border-left:3px solid #fbbf24;border-radius:10px;padding:0.8rem 1rem;font-size:0.82rem;color:#9ca3af;margin-bottom:1.5rem;line-height:1.5}\n'
    + '.m-banner b{color:#e0e0e0}\n'
    + '.m-card{background:#121215;border:1px solid #232329;border-radius:14px;padding:1.4rem 1.5rem;margin-bottom:1.4rem}\n'
    + '.m-card-head{display:flex;justify-content:space-between;align-items:center;gap:1rem;margin-bottom:1rem;flex-wrap:wrap}\n'
    + '.m-title{font-size:1.1rem;font-weight:700;color:#fff}\n'
    + '.m-ip{color:#6b7280;font-weight:400;font-size:0.85rem}\n'
    + '.m-badge{font-size:0.75rem;padding:0.25rem 0.7rem;border-radius:999px;border:1px solid #2d3748;white-space:nowrap}\n'
    + '.m-on{color:#34d399;border-color:#14532d;background:#0c1a12}\n'
    + '.m-start{color:#fbbf24;border-color:#78500f;background:#1a1408}\n'
    + '.m-off{color:#f87171;border-color:#7f1d1d;background:#1a0d0d}\n'
    + '.m-table{width:100%;border-collapse:collapse;margin-bottom:0.4rem}\n'
    + '.m-table th{text-align:left;color:#6b7280;font-size:0.7rem;text-transform:uppercase;letter-spacing:0.05em;padding:0.35rem 0.8rem 0.35rem 0;width:150px;vertical-align:top}\n'
    + '.m-table td{padding:0.35rem 0;font-size:0.88rem;border-bottom:1px solid #1a1a1f;word-break:break-word}\n'
    + '.m-src{font-size:0.65rem;padding:0.1rem 0.45rem;border-radius:999px;background:#14532d;color:#34d399;margin-left:0.4rem;vertical-align:middle}\n'
    + '.m-src-fb{background:#1f2937;color:#9ca3af}\n'
    + '.m-sub{color:#fbbf24;font-size:0.72rem;text-transform:uppercase;letter-spacing:0.06em;margin:1.1rem 0 0.45rem}\n'
    + 'pre{background:#0d0d0f;border:1px solid #232329;border-radius:10px;padding:0.8rem 1rem;font-size:0.8rem;line-height:1.55;color:#d1d5db;overflow-x:auto;font-family:ui-monospace,Consolas,monospace;margin-bottom:0.3rem}\n'
    + '.m-notes{font-size:0.8rem;color:#9ca3af;background:#101418;border-radius:10px;padding:0.7rem 0.9rem;margin-top:0.8rem;line-height:1.5}\n'
    + '.m-harnesses{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:0.8rem;margin-top:0.4rem}\n'
    + '.m-harness{background:#0d0d0f;border:1px solid #232329;border-radius:10px;padding:0.7rem 0.9rem}\n'
    + '.m-harness summary{display:flex;justify-content:space-between;align-items:center;cursor:pointer;list-style:none}\n'
    + '.m-harness summary::-webkit-details-marker{display:none}\n'
    + '.m-harness-title{font-size:0.85rem;font-weight:600;color:#e0e0e0}\n'
    + '.m-copy{background:#1f2937;border:1px solid #2d3748;color:#9ca3af;border-radius:6px;padding:0.15rem 0.5rem;font-size:0.75rem;cursor:pointer}\n'
    + '.m-copy:hover{color:#fbbf24}\n'
    + '.m-harness pre{margin-top:0.6rem;margin-bottom:0}\n'
    + '.m-harness-hint{font-size:0.72rem;color:#6b7280;margin-top:0.4rem;line-height:1.45}\n'
    + 'footer{color:#4b5563;font-size:0.75rem;margin-top:2rem;line-height:1.6}\n'
    + '</style>\n</head>\n<body>\n'
    + '<header>\n'
    + '  <div>\n'
    + '    <h1>🧠 Moteurs LLM — Docs harnais</h1>\n'
    + '    <div class="subtitle">Couples moteur d\'inférence + LLM local · connectables dans n\'importe quel harnais (hermes, dsh, pi, …) &nbsp;·&nbsp; ' + esc(ts) + '</div>\n'
    + '  </div>\n'
    + '  <a class="m-back" href="/">← Dashboard</a>\n'
    + '</header>\n'
    + '<div class="m-banner"><b>Auto-maintenue :</b> l\'état (moteur, modèle, quant, contexte) est lu en continu sur les serveurs (sonde d\'occupation, cache 1 s) et les blocs de config ci-dessous sont <b>générés depuis ces données</b> — la doc se met à jour toute seule quand le modèle ou le contexte change. Le contexte stable (hardware, scripts de lancement, notes) vit dans <b>data/llm-nodes.json</b> sur le serveur.</div>\n'
    + cards
    + '<footer>Source live : sonde /api/llm-occupancy du dashboard (GET /props · /v1/models · /slots sur chaque nœud).<br>Mettre à jour le contexte : éditer <code>data/llm-nodes.json</code> puis <code>docker restart openclaw-dash</code> (le JSON est relu au premier rendu après 30 s).</footer>\n'
    + '<script>\n'
    + 'function mCopy(ev, btn) {\n'
    + '  ev.preventDefault();\n'
    + '  var pre = btn.closest(".m-harness").querySelector("pre");\n'
    + '  if (!pre) return;\n'
    + '  var t = pre.textContent;\n'
    + '  function done() { btn.textContent = "✓"; setTimeout(function () { btn.textContent = "📋"; }, 1200); }\n'
    + '  if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(t).then(done, function () { fallback(); }); }\n'
    + '  else { fallback(); }\n'
    + '  function fallback() { var ta = document.createElement("textarea"); ta.value = t; document.body.appendChild(ta); ta.select(); try { document.execCommand("copy"); } catch (e) {} document.body.removeChild(ta); done(); }\n'
    + '}\n'
    + '</script>\n'
    + '</body>\n</html>\n';
}

module.exports = {
  esc, engineLabel, pickModel, fmtCtx, endpoint,
  hermesSnippet, dshSnippet, piSnippet, dshCredentialName,
  nodeCard, renderMoteursPage,
};
