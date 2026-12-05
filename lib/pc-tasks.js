// Tâches réellement en cours sur un PC — logique pure (aucune I/O).
//
// Règle Gabriel 30/11/2026 : un PC qui travaille ne doit JAMAIS afficher
// « Extinction dans X min ». Le compte à rebours du watchdog est une prévision
// d'INACTIVITÉ ; dès qu'une tâche tourne, la carte affiche « suspendue — tâche
// en cours » et le watchdog remet idle_since à zéro (pc-idle-watchdog.py).
//
// Deux sources de « tâche en cours » :
//   1. lock Pour IA vivante (state/pour-ia/<agent>.lock, wrapper pid vivant)
//   2. worker réservé par une session dsh (dsh_reserved du watchdog)
//   3. slots LLM occupés à l'instant (llm_busy du collecteur)
// Les trois sont injectées ici sous forme d'objets ; l'I/O reste dans index.js.

// Agent Pour IA -> carte PC du dashboard (miroir de POUR_IA_AGENT_HOSTS dans
// index.js : luna/dsh/pi sur .57, harry sur .224, ron sur .206, dobby sur .249).
const POUR_IA_AGENT_PC_CARD = {
  luna: 'marie', dsh: 'marie', pi: 'marie',
  harry: 'gabriel', ron: 'louis', dobby: 'boncoin',
};

// « dobby.lock » / « DOBBY » / « dobby » -> « dobby »
function normAgent(raw) {
  return String(raw || '').toLowerCase().trim().replace(/\.lock$/, '');
}

// locks : [{ agent, task, started_at, alive }] (alive = wrapper pid vivant)
// -> tâches vivantes hébergées par le PC `card` (nom de carte), plus récentes d'abord.
function activeTasksOnPc(card, locks) {
  const out = [];
  for (const l of (Array.isArray(locks) ? locks : [])) {
    if (!l || l.alive !== true) continue;
    const agent = normAgent(l.agent);
    if (POUR_IA_AGENT_PC_CARD[agent] !== card) continue;
    out.push({
      agent: agent,
      task: l.task ? String(l.task) : '',
      started_at: l.started_at || null,
    });
  }
  return out;
}

// Libellés lisibles des agents pour la carte PC (miroir de POUR_IA_DISP).
const POUR_IA_AGENT_LABELS = { luna: 'Luna', harry: 'Harry', ron: 'Ron', dobby: 'Dobby', dsh: 'DSH', pi: 'Pi', llm: 'LLM' };

// Vue prête à afficher des tâches en cours (demande Gabriel 05/12/2026 :
// « je veux savoir la tâche en cours sur la carte d'un PC »). Entrée :
// pcTaskInProgress() de index.js — [{ agent, task, started_at }]. Sortie :
// [{ agent, who, name, age_min }] — who = libellé humain, name tronqué,
// age_min = minutes écoulées depuis started_at (null si inconnu/invalide).
function taskInProgressView(tasks, nowMs, maxLen) {
  const now = nowMs || Date.now();
  const lim = maxLen || 72;
  return (Array.isArray(tasks) ? tasks : [])
    .filter(Boolean)
    .map((t) => {
      const agent = normAgent(t.agent);
      const who = POUR_IA_AGENT_LABELS[agent]
        || (agent ? agent.charAt(0).toUpperCase() + agent.slice(1) : '');
      let name = String((t && t.task) || '').trim() || 'tâche en cours';
      if (name.length > lim) name = name.slice(0, lim - 1).trim() + '…';
      let ageMin = null;
      if (t.started_at) {
        const ms = now - new Date(t.started_at).getTime();
        if (!isNaN(ms)) ageMin = Math.max(0, Math.round(ms / 60000));
      }
      return { agent, who, name, age_min: ageMin };
    })
    .filter((v) => v.name);
}

// Résumé court pour la carte : « Dobby · Devis isolation extérieure… »
// (nom de tâche tronqué, plusieurs tâches -> « +N »).
function taskSummary(tasks, maxLen) {
  const lim = maxLen || 42;
  const list = Array.isArray(tasks) ? tasks.filter(Boolean) : [];
  if (!list.length) return '';
  const t = list[0];
  const agent = t.agent ? String(t.agent).charAt(0).toUpperCase() + String(t.agent).slice(1) : '';
  let name = String(t.task || '').trim();
  if (name.length > lim) name = name.slice(0, lim - 1).trim() + '…';
  const head = agent && name ? agent + ' · ' + name : (agent || name || 'tâche en cours');
  return list.length > 1 ? head + ' (+' + (list.length - 1) + ')' : head;
}

module.exports = { POUR_IA_AGENT_PC_CARD, POUR_IA_AGENT_LABELS, normAgent, activeTasksOnPc, taskSummary, taskInProgressView };
