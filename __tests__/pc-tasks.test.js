// Tests unitaires — lib/pc-tasks.js (tâches en cours sur un PC).
// Règle : une tâche vivante hébergée par un PC interdit tout compte à rebours
// d'extinction sur ce PC.
import { describe, it, expect } from 'vitest';
import { activeTasksOnPc, taskSummary, normAgent, taskInProgressView, POUR_IA_AGENT_PC_CARD } from '../lib/pc-tasks.js';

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
