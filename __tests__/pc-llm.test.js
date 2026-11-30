// Tests unitaires — lib/pc-llm.js
// Fusion du relevé du collecteur SSH avec la sonde HTTP d'occupation.
// Bug couvert : la carte SkillORP (.249) affichait « arrêté » alors que NInfer
// servait qwen3.8-27b-uncensored (le collecteur ne cherchait que llama-server).
import { describe, it, expect } from 'vitest';
import { engineLabel, occNodeToCardLlm, procToCardLlm, mergeCardLlm } from '../lib/pc-llm.js';
import { occParseProc } from '../lib/occ.js';

// Nœud /api/llm-occupancy réel observé sur .249 en NInfer.
const NINFER_NODE = {
  id: 'boncoin', engine: 'ninfer', engine_src: 'probe', quant: 'IQ4_XS',
  state: 'online', model: 'qwen3.8-27b-uncensored', slots: 1, active: 0,
  busy: false, n_ctx: 262144,
};

// Relevé du collecteur, faux : il ne connaît pas NInfer.
const COLLECTOR_STALE = {
  cpu: 16.4, mem_pct: 21.1, llm_status: 'inactive', llm_model: 'arrêté',
  llm_slots_total: '0', llm_slots_used: '0', llm_engine: '',
};

describe('engineLabel', () => {
  it('mappe les moteurs internes vers les libellés carte', () => {
    expect(engineLabel('ninfer')).toBe('NInfer');
    expect(engineLabel('basalt')).toBe('Basalt');
    expect(engineLabel('strata')).toBe('Strata');
    expect(engineLabel('llama')).toBe('llama.cpp');
  });
  it('inconnu → null', () => {
    expect(engineLabel('tensorrt')).toBeNull();
    expect(engineLabel(null)).toBeNull();
  });
});

describe('occNodeToCardLlm', () => {
  it('nœud NInfer en ligne → champs carte complets', () => {
    const llm = occNodeToCardLlm(NINFER_NODE);
    expect(llm).not.toBeNull();
    expect(llm.llm_status).toBe('active');
    expect(llm.llm_engine).toBe('NInfer');
    expect(llm.llm_model).toBe('qwen3.8-27b-uncensored');
    expect(llm.llm_quant).toBe('IQ4_XS');
    expect(llm.llm_ctx).toBe(262144);
    expect(llm.llm_slots_total).toBe(1);
    expect(llm.llm_slots_used).toBe(0);
    expect(llm.llm_busy).toBe(0);
  });

  it('occupé → llm_busy = 1', () => {
    const llm = occNodeToCardLlm(Object.assign({}, NINFER_NODE, { active: 1, busy: true }));
    expect(llm.llm_busy).toBe(1);
    expect(llm.llm_slots_used).toBe(1);
  });

  it('offline/stopped → null (on garde le relevé du collecteur)', () => {
    expect(occNodeToCardLlm(Object.assign({}, NINFER_NODE, { state: 'offline' }))).toBeNull();
    expect(occNodeToCardLlm(Object.assign({}, NINFER_NODE, { state: 'stopped' }))).toBeNull();
    expect(occNodeToCardLlm(null)).toBeNull();
  });
});

describe('mergeCardLlm', () => {
  it('NInfer en ligne corrige un collecteur qui dit « arrêté »', () => {
    const out = mergeCardLlm(COLLECTOR_STALE, NINFER_NODE);
    expect(out.llm_status).toBe('active');
    expect(out.llm_engine).toBe('NInfer');
    expect(out.llm_model).toBe('qwen3.8-27b-uncensored');
    expect(out.llm_quant).toBe('IQ4_XS');
    expect(out.llm_ctx).toBe(262144);
    expect(out.llm_source).toBe('occupancy');
    // Les métriques machine du collecteur ne sont PAS écrasées.
    expect(out.cpu).toBe(16.4);
    expect(out.mem_pct).toBe(21.1);
  });

  it('nœud hors ligne → état du collecteur conservé, rien d inventé', () => {
    const out = mergeCardLlm(COLLECTOR_STALE, Object.assign({}, NINFER_NODE, { state: 'offline' }));
    expect(out.llm_status).toBe('inactive');
    expect(out.llm_model).toBe('arrêté');
    // Aucune source ne sait : on affiche « ? », jamais une valeur inventée.
    expect(out.llm_quant).toBe('?');
    expect(out.llm_kv).toBe('?');
    // Le payload d origine n est pas muté.
    expect(COLLECTOR_STALE).not.toHaveProperty('llm_kv');
  });

  it('payload absent → ne casse pas', () => {
    expect(mergeCardLlm(null, NINFER_NODE).llm_status).toBe('active');
    expect(mergeCardLlm(null, null)).toEqual({});
  });
});

// ─── Cache KV + quantification des poids (auto-détection) ────────────────────
// Références RÉELLES relevées en prod (30/11/2026) : Louis = poids Q4_K_M, KV
// K q8_0 / V q4_0 + drafter q4_0/q4_0 ; Marie = Q4_K_M, KV q8_0/q8_0 ;
// SkillORP = IQ4_XS, KV rk4v4 ; .224 = Q4_K_XL (Strata).
const LOUIS_CMD = '/home/gab/llm/llama.cpp-dflash2/build/bin/llama-server -m /media/models/Swift-1.5-Qwen3.8-27B-Q4_K_M.gguf'
  + ' --spec-type draft-dflash --spec-draft-model /home/gab/llm/Qwen3.8-27B-DFlash2-Q4_K_M.gguf'
  + ' -ctkd q4_0 -ctvd q4_0 -ngl 99 -c 262144 --parallel 1 -fa on --jinja'
  + ' --cache-type-k q8_0 --cache-type-v q4_0 --host 0.0.0.0 --port 8080';

const MARIE_CMD = '/home/gab/llm/llama-server -m /home/gab/llm/Swift-1.5-Qwen3.8-27B-Q4_K_M.gguf'
  + ' --mmproj /home/gab/llm/mmproj.gguf -c 262144 --parallel 2 --cache-type-k q8_0 --cache-type-v q8_0';

const SKILLORP_CMD = '/home/gab/ninfer/ninfer-serve /home/gab/ninfer/qwen38-unc-iq4xs.ninfer --host 0.0.0.0'
  + ' --port 8080 --max-context 262144 --devices 0,1 --kv-dtype rk4v4';

describe('procToCardLlm', () => {
  it('processus llama.cpp lu en SSH → carte complète (moteur, poids, KV, ctx, slots)', () => {
    const proc = occParseProc(LOUIS_CMD);
    const llm = procToCardLlm(proc);
    expect(llm.llm_status).toBe('active');
    expect(llm.llm_engine).toBe('llama.cpp');
    expect(llm.llm_model).toBe('Swift-1.5-Qwen3.8-27B-Q4_K_M.gguf');
    expect(llm.llm_quant).toBe('Q4_K_M');
    expect(llm.llm_kv).toBe('K q8_0 / V q4_0');
    expect(llm.llm_kv_draft).toBe('q4_0/q4_0');
    expect(llm.llm_ctx).toBe(262144);
    expect(llm.llm_slots_total).toBe(1);
    expect(llm.llm_source).toBe('process');
  });

  it('rien de reconnaissable → null (aucune carte inventée)', () => {
    expect(procToCardLlm(null)).toBeNull();
    expect(procToCardLlm(occParseProc('/usr/bin/bash -lc ls'))).toBeNull();
  });
});

describe('mergeCardLlm — poids + cache KV', () => {
  it('Marie : KV q8_0/q8_0 et poids Q4_K_M depuis la cmdline', () => {
    const out = mergeCardLlm({ cpu: 8, llm_status: 'inactive', llm_cmd: MARIE_CMD }, null, null);
    expect(out.llm_quant).toBe('Q4_K_M');
    expect(out.llm_kv).toBe('K q8_0 / V q8_0');
    expect(out.llm_kv_draft).toBeNull();
  });

  it('SkillORP : NInfer --kv-dtype rk4v4 + poids IQ4_XS', () => {
    const out = mergeCardLlm({ cpu: 8, llm_cmd: SKILLORP_CMD }, null, null);
    expect(out.llm_quant).toBe('IQ4_XS');
    expect(out.llm_kv).toBe('rk4v4');
  });

  it('le drafter (-ctkd/-ctvd) ne déteint pas sur la quantification des poids', () => {
    // Sans nom de fichier quantifié, seul -ctkd q4_0 est présent : on ne doit PAS
    // annoncer Q4_0 comme quantification des poids.
    const out = mergeCardLlm({ cpu: 1, llm_cmd: 'llama-server -m /models/foo.gguf -ctkd q4_0 -ctvd q4_0' }, null, null);
    expect(out.llm_quant).toBe('?');
    expect(out.llm_kv_draft).toBe('q4_0/q4_0');
  });

  it('proc en ligne sans nœud HTTP → llm_source=process et KV du processus', () => {
    const out = mergeCardLlm({ cpu: 3, llm_status: 'inactive', llm_model: 'arrêté' }, null, occParseProc(MARIE_CMD));
    expect(out.llm_status).toBe('active');
    expect(out.llm_source).toBe('process');
    expect(out.llm_kv).toBe('K q8_0 / V q8_0');
    expect(out.llm_ctx).toBe(262144);
    expect(out.llm_slots_total).toBe(2);
  });

  it('nœud HTTP prioritaire sur le processus (état live)', () => {
    const out = mergeCardLlm({ cpu: 3 }, NINFER_NODE, occParseProc(MARIE_CMD));
    expect(out.llm_source).toBe('occupancy');
    expect(out.llm_model).toBe('qwen3.8-27b-uncensored');
    expect(out.llm_quant).toBe('IQ4_XS');
  });
});

// ─── Carte .224 : le collecteur Windows se trompe (Basalt / strata-lowmem) ───
// Relevé réel du collecteur : il lit un lancement précédent
// (`python.exe … basalt-run\strata-lowmem.json`) et étiquette Basalt. Le
// processus VIVANT, lui, est strata.exe --serve. Le processus doit gagner.
const COLLECTOR_224_FAKE = {
  cpu: 100, mem_pct: 58.8, llm_status: 'active',
  llm_engine: 'Basalt', llm_model: 'strata-lowmem', llm_quant: '?', llm_ctx: 0,
  llm_cmd: 'C:\\llm\\strata\\.venv\\Scripts\\python.exe C:\\llm\\strata\\serve\\server.py C:\\llm\\basalt-run\\strata-lowmem.json',
};
const STRATA_PROC_224 = occParseProc([
  '28692 C:\\llm\\strata\\engine\\strata-vision.exe --mmproj C:\\models\\mmproj-BF16.gguf --model C:\\models\\Qwen3.8-Flash-Next-UD-Q4_K_XL-00001-of-00004.gguf --gpu',
  '26160 C:\\llm\\strata\\engine\\strata.exe --serve --pack C:\\models\\Strata-data\\packs\\unsloth-ud-q4_k_xl --native C:\\models\\Strata-data\\models\\Qwen3.8-Flash-Next-UD-Q4_K_XL-00001-of-00004.gguf --max-context 262144 --kv int8 --kv-resident 32768 --vision',
  '38628 E:\\OpenWhispr\\resources\\bin\\llama-server-win32-x64-cpu.exe --model C:\\models\\Qwen_Qwen3.5-2B-Q4_K_M.gguf --port 8221 --ctx-size 16384',
].join('\n'));

describe('mergeCardLlm — .224 : le processus vivant corrige le collecteur', () => {
  it('Strata + modèle + Q4_K_XL + KV int8 + ctx 262144, source process', () => {
    const out = mergeCardLlm(COLLECTOR_224_FAKE, null, STRATA_PROC_224);
    expect(out.llm_status).toBe('active');
    expect(out.llm_engine).toBe('Strata');
    expect(out.llm_model).toBe('Qwen3.8-Flash-Next-UD-Q4_K_XL.gguf');
    expect(out.llm_quant).toBe('Q4_K_XL');
    expect(out.llm_kv).toBe('int8');
    expect(out.llm_ctx).toBe(262144);
    expect(out.llm_source).toBe('process');
    // La cmdline affichée est celle du processus VIVANT, pas le basalt-run du collecteur.
    expect(out.llm_cmd).toContain('strata.exe --serve');
    expect(out.llm_cmd).not.toContain('basalt-run');
    // Métriques machine du collecteur intactes.
    expect(out.cpu).toBe(100);
    expect(out.mem_pct).toBe(58.8);
  });

  it('un moteur différent n hérite jamais du modèle du collecteur', () => {
    // Processus Strata sans modèle lisible : on affiche inconnu, jamais
    // « strata-lowmem » (modèle d un lancement Basalt).
    const p = occParseProc('python.exe C:\\llm\\strata\\serve\\server.py C:\\llm\\basalt-run\\strata-lowmem.json');
    const out = mergeCardLlm(COLLECTOR_224_FAKE, null, p);
    expect(out.llm_engine).toBe('Strata');
    expect(out.llm_model).toBe('');
  });
});
