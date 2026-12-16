// Tests unitaires — lib/pc-tasks.js (tâches en cours sur un PC).
// Règle : une tâche vivante hébergée par un PC interdit tout compte à rebours
// d'extinction sur ce PC.
import { describe, it, expect } from 'vitest';
import { activeTasksOnPc, taskSummary, normAgent, taskInProgressView, POUR_IA_AGENT_PC_CARD, tasksPerHourFromEvents, medianNum } from '../lib/pc-tasks.js';

describe('normAgent', () => {
  it('retire .lock et normalise la casse', () => {
    expect(normAgent('dobby.lock')).toBe('dobby');
    expect(normAgent('DOBBY')).toBe('dobby');
    expect(normAgent(' luna ')).toBe('luna');
    expect(normAgent(null)).toBe('');
  });
});

describe('activeTasksOnPc', () => {
  const locks = [
    { agent: 'dobby.lock', task: 'Devis isolation', alive: true },
    { agent: 'luna', task: 'Quittance', alive: true },
    { agent: 'ron', task: 'Photo', alive: false },      // wrapper mort → fantôme
    { agent: 'dsh', task: 'Plan', alive: true },
  ];

  it('mappe dobby -> carte boncoin (PC SkillORP)', () => {
    const t = activeTasksOnPc('boncoin', locks);
    expect(t).toHaveLength(1);
    expect(t[0].agent).toBe('dobby');
    expect(t[0].task).toBe('Devis isolation');
  });

  it('ignore les locks mortes', () => {
    expect(activeTasksOnPc('louis', locks)).toHaveLength(0);
  });

  it('plusieurs agents sur le même PC (marie : luna + dsh)', () => {
    expect(activeTasksOnPc('marie', locks).map(t => t.agent)).toEqual(['luna', 'dsh']);
  });

  it('entrées invalides → tableau vide, jamais d’exception', () => {
    expect(activeTasksOnPc('marie', null)).toEqual([]);
    expect(activeTasksOnPc('marie', [{ agent: null, alive: true }])).toEqual([]);
    expect(activeTasksOnPc('inconnu', locks)).toEqual([]);
  });

  it('mapping agent -> carte complet', () => {
    expect(POUR_IA_AGENT_PC_CARD.dobby).toBe('boncoin');
    expect(POUR_IA_AGENT_PC_CARD.harry).toBe('gabriel');
    expect(POUR_IA_AGENT_PC_CARD.ron).toBe('louis');
    expect(POUR_IA_AGENT_PC_CARD.luna).toBe('marie');
  });
});

describe('taskSummary', () => {
  it('nom d’agent capitalisé + tâche', () => {
    expect(taskSummary([{ agent: 'dobby', task: 'Devis isolation' }])).toBe('Dobby · Devis isolation');
  });

  it('tronque une tâche trop longue', () => {
    const s = taskSummary([{ agent: 'luna', task: 'a'.repeat(80) }], 20);
    const name = s.replace(/^Luna · /, '');
    expect(name).toHaveLength(20);
    expect(name.endsWith('…')).toBe(true);
  });

  it('compte les tâches supplémentaires', () => {
    expect(taskSummary([{ agent: 'luna', task: 'A' }, { agent: 'dsh', task: 'B' }])).toBe('Luna · A (+1)');
  });

  it('vide → chaîne vide (pas de texte inventé)', () => {
    expect(taskSummary([])).toBe('');
    expect(taskSummary(null)).toBe('');
  });
});

describe('taskInProgressView', () => {
  const now = Date.parse('2026-12-05T19:50:00+01:00');

  it('libellé humain + âge en minutes depuis started_at', () => {
    const v = taskInProgressView(
      [{ agent: 'luna', task: 'Quittance', started_at: '2026-12-05T19:47:00+01:00' }], now);
    expect(v).toEqual([{ agent: 'luna', who: 'Luna', name: 'Quittance', age_min: 3 }]);
  });

  it('dsh et llm ont un libellé dédié', () => {
    const v = taskInProgressView([
      { agent: 'dsh', task: 'session dsh en cours' },
      { agent: 'llm', task: 'inférence en cours' },
    ], now);
    expect(v.map(x => x.who)).toEqual(['DSH', 'LLM']);
  });

  it('agent inconnu → capitalize, âge null sans started_at', () => {
    const v = taskInProgressView([{ agent: 'gemini', task: 'X' }], now);
    expect(v[0].who).toBe('Gemini');
    expect(v[0].age_min).toBeNull();
  });

  it('tronque le nom au-delà de maxLen', () => {
    const v = taskInProgressView([{ agent: 'luna', task: 'a'.repeat(100) }], now, 20);
    expect(v[0].name).toHaveLength(20);
    expect(v[0].name.endsWith('…')).toBe(true);
  });

  it('started_at invalide → age_min null (jamais NaN)', () => {
    const v = taskInProgressView([{ agent: 'luna', task: 'X', started_at: 'pourri' }], now);
    expect(v[0].age_min).toBeNull();
  });

  it('entrée vide / null → tableau vide, jamais d’exception', () => {
    expect(taskInProgressView(null, now)).toEqual([]);
    expect(taskInProgressView([], now)).toEqual([]);
    expect(taskInProgressView([null, { agent: 'luna' }], now)).toHaveLength(1); // repli « tâche en cours »
  });
});

// ── Vitesse tâches/heure depuis les tâches récentes (demande 16/12/2026) ──
describe('medianNum', () => {
  it('médiane impaire et paire', () => {
    expect(medianNum([5, 1, 3]).median).toBe(3);
    expect(medianNum([4, 1, 3, 2]).median).toBe(2.5);
    expect(medianNum([])).toBeNull();
  });
});

describe('tasksPerHourFromEvents', () => {
  const day = 24 * 3600 * 1000;
  const now = Date.now();
  const ev = (daysAgo, durS) => ({ start: new Date(now - daysAgo * day).toISOString(), dur_s: durS });

  it('fenêtre 7 j utilisée quand >= 5 tâches récentes', () => {
    const evs = [ev(1, 600), ev(2, 900), ev(3, 300), ev(4, 1200), ev(6, 600), ev(20, 99999)];
    const r = tasksPerHourFromEvents(evs, now);
    expect(r.ok).toBe(true);
    expect(r.window_kind).toBe('7j');
    expect(r.n).toBe(5);                       // la tâche a 20 j est exclue
    // durées fenêtrées triées : 300,600,600,900,1200 -> médiane 600 s -> 6 tâches/h
    expect(r.median_s).toBe(600);
    expect(r.tasks_per_hour).toBe(6);
  });

  it('repli 30 dernières tâches quand moins de 5 sur 7 j', () => {
    const evs = [ev(1, 600), ev(2, 900), ev(10, 300), ev(15, 1200), ev(25, 600), ev(28, 900)];
    const r = tasksPerHourFromEvents(evs, now);
    expect(r.ok).toBe(true);
    expect(r.window_kind).toBe('30dernieres');
    expect(r.n).toBe(6);
    // triées : 300,600,600,900,900,1200 -> médiane (600+900)/2 = 750 s -> 4.8 tph
    expect(r.median_s).toBe(750);
    expect(r.tasks_per_hour).toBe(4.8);
  });

  it('repli borné à 30 tâches', () => {
    const evs = [];
    for (let i = 0; i < 40; i++) evs.push(ev(8 + i * 0.5, 600));   // toutes hors 7 j
    const r = tasksPerHourFromEvents(evs, now);
    expect(r.ok).toBe(true);
    expect(r.window_kind).toBe('30dernieres');
    expect(r.n).toBe(30);
  });

  it('moins de 5 tâches même en repli → pending', () => {
    const r = tasksPerHourFromEvents([ev(1, 600), ev(10, 900), ev(20, 300)], now);
    expect(r.ok).toBe(false);
    expect(r.pending).toBe(true);
    expect(r.n).toBe(3);
    expect(r.need).toBe(5);
  });

  it('aucune tâche → pending n=0', () => {
    const r = tasksPerHourFromEvents([], now);
    expect(r.ok).toBe(false);
    expect(r.n).toBe(0);
  });

  it('tâches sans dur_s ignorées', () => {
    const evs = [ev(1, 600), { start: new Date(now - day).toISOString(), dur_s: null }, ev(2, 600), ev(3, 600), ev(4, 600), ev(5, 600)];
    const r = tasksPerHourFromEvents(evs, now);
    expect(r.ok).toBe(true);
    expect(r.n).toBe(5);
  });

  it('window.from = plus ancienne, window.to = plus récente', () => {
    const evs = [ev(1, 600), ev(2, 600), ev(3, 600), ev(4, 600), ev(6, 600)];
    const r = tasksPerHourFromEvents(evs, now);
    expect(new Date(r.window.to).getTime()).toBeGreaterThan(new Date(r.window.from).getTime());
  });
});
