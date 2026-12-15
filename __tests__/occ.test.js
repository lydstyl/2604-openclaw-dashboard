// Tests unitaires — lib/occ.js (stats occupation LLM par slot).
// Logique pure : agrège le tableau de slots renvoyé par le serveur LLM.
import { describe, it, expect } from 'vitest';
import { occSlotsStats, occPickModelName, occDetectEngine, occPickSlotCount,
         occPickQuant, occNormalizeQuant, occQuantFromText, occQuantFromMetaFtype, occDetectEngineFromCmdline,
         occIsLoading, occParseProc, occKvFromText, occKvLabel, occKvDraftLabel,
         occCardState, occQuantFromCmdline, occCmdlineModel,
         occDecodedOf as occDecodedOfSlots, occTpsFromDecoded } from '../lib/occ.js';

describe('occSlotsStats', () => {
  it('tableau vide → zéro', () => {
    const s = occSlotsStats([]);
    expect(s.slots).toBe(0);
    expect(s.active).toBe(0);
    expect(s.prompt_tokens).toBeNull();
    expect(s.n_ctx).toBeNull();
    expect(s.perSlot).toEqual([]);
  });

  it('null / non-tableau → zéro (pas d’exception)', () => {
    expect(occSlotsStats(null).slots).toBe(0);
    expect(occSlotsStats(undefined).slots).toBe(0);
  });

  it('compte slots + actifs', () => {
    const slots = [
      { id: 0, is_processing: true, n_prompt_tokens: 1000, n_ctx: 131072 },
      { id: 1, is_processing: false, n_prompt_tokens: 5000, n_ctx: 131072 },
    ];
    const s = occSlotsStats(slots);
    expect(s.slots).toBe(2);
    expect(s.active).toBe(1);
  });

  it('prompt_tokens = max des slots + n_ctx associé', () => {
    const slots = [
      { id: 0, n_prompt_tokens: 1000, n_ctx: 32768 },
      { id: 1, n_prompt_tokens: 8000, n_ctx: 131072 },
      { id: 2, n_prompt_tokens: 4000, n_ctx: 65536 },
    ];
    const s = occSlotsStats(slots);
    expect(s.prompt_tokens).toBe(8000);
    expect(s.n_ctx).toBe(131072);
    expect(s.perSlot).toHaveLength(3);
  });

  it('entrées nulles / malformées ignorées', () => {
    const slots = [null, 'x', 42, { id: 5, n_prompt_tokens: 1234, n_ctx: 1000 }];
    const s = occSlotsStats(slots);
    expect(s.slots).toBe(4); // length du tableau
    expect(s.active).toBe(0);
    expect(s.prompt_tokens).toBe(1234);
  });

  it('slot sans n_prompt_tokens valide → pas de perSlot', () => {
    const s = occSlotsStats([{ id: 0, n_prompt_tokens: 0 }, { id: 1, n_prompt_tokens: null }]);
    expect(s.prompt_tokens).toBeNull();
    expect(s.perSlot).toEqual([]);
  });
});

describe('occPickModelName', () => {
  it('llama.cpp : model_alias = chemin complet → basename du fichier', () => {
    expect(occPickModelName({
      model_alias: '/home/gab/llm/Swift-1.5-Qwen3.8-27B-Q4_K_M.gguf',
      model_path: '/home/gab/llm/Swift-1.5-Qwen3.8-27B-Q4_K_M.gguf',
    }, null)).toBe('Swift-1.5-Qwen3.8-27B-Q4_K_M.gguf');
  });

  it('NInfer : alias lisible conservé (model_path = artefact .ninfer)', () => {
    expect(occPickModelName({
      model_alias: 'qwen3.8-27b-uncensored',
      model_path: '/home/gab/ninfer/qwen38-unc-iq4xs.ninfer',
    }, null)).toBe('qwen3.8-27b-uncensored');
  });

  it('alias = nom de fichier seul (sans chemin) → basename quand même', () => {
    expect(occPickModelName({ model_alias: 'mon-modele.gguf', model_path: null }, null)).toBe('mon-modele.gguf');
  });

  it('props absent (sonde en cache) → repli /health.model', () => {
    expect(occPickModelName(null, 'qwen3.8-flash-next')).toBe('qwen3.8-flash-next');
  });

  it('rien → null', () => {
    expect(occPickModelName(null, null)).toBeNull();
  });
});

describe('occDetectEngine', () => {
  it('ninfer / basalt / strata / llama.cpp', () => {
    expect(occDetectEngine('ninfer 2026-11-29.8+06899e3 (nvcc 13.4)', 'llama')).toBe('ninfer');
    expect(occDetectEngine('Basalt 0.9.1 (cuda 13)', 'llama')).toBe('basalt');
    expect(occDetectEngine('Strata 0.1.44.1', 'llama')).toBe('strata');
    expect(occDetectEngine('llama.cpp b7482', 'ninfer')).toBe('llama');
  });

  it('build_info court « b1-bed0a85 » (llama.cpp) reconnu', () => {
    expect(occDetectEngine('b1-bed0a85', null)).toBe('llama');
  });

  it('build_info inconnu / absent → moteur configuré', () => {
    expect(occDetectEngine('machin 1.0', 'ninfer')).toBe('ninfer');
    expect(occDetectEngine(null, 'llama')).toBe('llama');
  });
});

describe('occPickQuant', () => {
  it('llama.cpp : model_ftype « Q4_K - Medium » → Q4_K_M', () => {
    expect(occNormalizeQuant('Q4_K - Medium')).toBe('Q4_K_M');
    expect(occPickQuant({ model_ftype: 'Q4_K - Medium' }, 'Swift-1.5-Qwen3.8-27B-Q4_K_M.gguf')).toBe('Q4_K_M');
  });

  it('Strata (.224) : déduit de l alias « -ud-q4_k_xl »', () => {
    expect(occPickQuant({ model_alias: 'qwen3.8-flash-next-unsloth-ud-q4_k_xl', model_ftype: null }, 'qwen3.8-flash-next-unsloth-ud-q4_k_xl')).toBe('Q4_K_XL');
  });

  it('NInfer (.249) : artefact « iq4xs » (méta composite ignorée)', () => {
    expect(occPickQuant({
      model_alias: 'qwen3.8-27b-uncensored',
      model_path: '/home/gab/ninfer/qwen38-unc-iq4xs.ninfer',
      model_ftype: 'bf16+fp32+gguf_iq4_xs+gguf_q5_k',
    }, 'qwen3.8-27b-uncensored')).toBe('IQ4_XS');
  });

  it('nom de fichier GGUF classique', () => {
    expect(occQuantFromText('/media/models/Swift-1.5-Qwen3.8-27B-Q6_K.gguf')).toBe('Q6_K');
    expect(occQuantFromText('modele-q8_0.gguf')).toBe('Q8_0');
  });

  it('aucune quantification identifiable → null (pas de valeur inventée)', () => {
    expect(occPickQuant(null, 'modele-inconnu')).toBeNull();
    expect(occPickQuant({ model_ftype: 'bf16+fp32+gguf_q5_k' }, 'alias')).toBeNull();
  });
});

// Source n°3 : `meta.ftype` de GET /v1/models. NInfer n'expose PAS model_ftype
// dans /props ; il met la composition des tenseurs dans meta.ftype, où la
// quantification des POIDS est le PREMIER token `gguf_<quant>`.
describe('occQuantFromMetaFtype / occPickQuant — meta.ftype (/v1/models)', () => {
  // Valeur réellement servie par NInfer sur .206 (carte PC Louis, 30/11/2026).
  const NINFER_FTYPE = 'bf16+fp32+gguf_iq4_xs+gguf_q4_0+gguf_q4_k+gguf_q5_k+gguf_q6_k'
    + '+gguf_q8_0+int32+q4_g64_fp16+q5_g64_fp16+q6_g64_fp16+q8_g32_fp16';

  it('cas NInfer réel : artefact sans quant dans son nom → IQ4_XS', () => {
    expect(occQuantFromMetaFtype(NINFER_FTYPE)).toBe('IQ4_XS');
    // /props NInfer = build_info seulement (pas de model_ftype), artefact nu.
    expect(occPickQuant({ build_info: 'ninfer 2026-11-29.8+06899e3' },
      'swift15-qwen38-27b', NINFER_FTYPE)).toBe('IQ4_XS');
  });

  it('ftype composite avec plusieurs gguf_* : seul le PREMIER compte (poids)', () => {
    expect(occQuantFromMetaFtype('bf16+gguf_q5_k+gguf_q8_0+gguf_q4_0')).toBe('Q5_K');
    expect(occQuantFromMetaFtype('gguf_q4_k_xl+gguf_q8_0')).toBe('Q4_K_XL');
    expect(occQuantFromMetaFtype('fp16+gguf_q6_k')).toBe('Q6_K');
    // le PREMIER token l'emporte même si un nom d'artefact dit autre chose
    expect(occPickQuant(null, 'modele-q8_0.ninfer', 'bf16+gguf_iq4_xs')).toBe('IQ4_XS');
  });

  it('NInfer Qwen4 UD-Q4_K_M : q4km dans l alias/artefact prime sur la table n-grammes iq4_xs', () => {
    expect(occPickQuant({ build_info: 'ninfer 2026-12-04' },
      'qwen4-35b-a3b-q4km', NINFER_FTYPE)).toBe('Q4_K_M');
    expect(occPickQuant({ model_path: '/home/gab/ninfer/models/qwen4-q4km.ninfer' },
      'qwen4-35b-a3b-q4km', NINFER_FTYPE)).toBe('Q4_K_M');
  });

  it('llama.cpp normal : model_ftype de /props prime sur meta.ftype', () => {
    expect(occQuantFromMetaFtype('Q4_K - Medium')).toBe('Q4_K_M');
    expect(occPickQuant({ model_ftype: 'Q4_K - Medium' }, 'x.gguf', 'bf16+gguf_q8_0')).toBe('Q4_K_M');
  });

  it('méta inexploitable → null, jamais le cache KV pour les poids', () => {
    expect(occQuantFromMetaFtype(null)).toBeNull();
    expect(occQuantFromMetaFtype('')).toBeNull();
    expect(occQuantFromMetaFtype('bf16+fp32+int32')).toBeNull();
    expect(occQuantFromMetaFtype('rk4v4')).toBeNull();          // --kv-dtype n'est pas un poids
    expect(occPickQuant({}, 'swift15-qwen38-27b', 'bf16+int32')).toBeNull();
  });
});

describe('occDetectEngineFromCmdline', () => {
  it('ninfer-serve / llama-server / serve/server.py + strata / basalt', () => {
    expect(occDetectEngineFromCmdline('/home/gab/ninfer/ninfer-serve /home/gab/ninfer/x.ninfer', null)).toBe('ninfer');
    expect(occDetectEngineFromCmdline('/home/gab/llm/llama.cpp/build/bin/llama-server -m x.gguf', null)).toBe('llama');
    expect(occDetectEngineFromCmdline('python3 /opt/strata/serve/server.py', null)).toBe('strata');
    expect(occDetectEngineFromCmdline('/opt/basalt/bin/basalt-serve --port 8080', null)).toBe('basalt');
  });

  it('sortie vide / erreur SSH → moteur configuré', () => {
    expect(occDetectEngineFromCmdline('', 'llama')).toBe('llama');
    expect(occDetectEngineFromCmdline(null, 'ninfer')).toBe('ninfer');
  });
});

describe('occIsLoading', () => {
  it('503 « Loading model » = en chargement, pas arrêté', () => {
    expect(occIsLoading({ ok: true, data: { error: { message: 'Loading model', type: 'unavailable_error', code: 503 } } })).toBe(true);
  });
  it('tableau de slots valide → pas en chargement', () => {
    expect(occIsLoading({ ok: true, data: [{ id: 0 }] })).toBe(false);
  });
  it('erreur réseau → pas « en chargement » (état inconnu)', () => {
    expect(occIsLoading({ ok: false, data: null, error: 'ECONNREFUSED' })).toBe(false);
    expect(occIsLoading(null)).toBe(false);
  });
});

describe('occPickSlotCount', () => {
  it('capacité déclarée fait foi (NInfer : total_slots 1, /slots 2)', () => {
    expect(occPickSlotCount(1, 2, 0)).toBe(1);
  });

  it('llama.cpp --parallel 2 : 2', () => {
    expect(occPickSlotCount(2, 2, 0)).toBe(2);
  });

  it('jamais moins que les slots actifs (pas de « 2/1 »)', () => {
    expect(occPickSlotCount(1, 2, 2)).toBe(2);
  });

  it('pas de capacité déclarée → longueur du tableau', () => {
    expect(occPickSlotCount(null, 3, 0)).toBe(3);
    expect(occPickSlotCount(undefined, 0, 0)).toBe(0);
  });
});

// ─── Lecture de la ligne de commande (dernier recours sans HTTP) ─────────────
// Cas réels : Marie/Louis = llama.cpp (llama-server), SkillORP = NInfer.
const MARIE_PS = 'gab 2619 /home/gab/llm/llama-server -m /home/gab/llm/Swift-1.5-Qwen3.8-27B-Q4_K_M.gguf'
  + ' --mmproj /home/gab/llm/mmproj-F16.gguf -c 262144 --parallel 2 --cache-type-k q8_0 --cache-type-v q8_0';

describe('occParseProc', () => {
  it('llama.cpp : moteur, modèle, poids, KV, ctx, slots, vision', () => {
    const p = occParseProc(MARIE_PS);
    expect(p.engine).toBe('llama');
    expect(p.model).toBe('Swift-1.5-Qwen3.8-27B-Q4_K_M.gguf');
    expect(p.quant).toBe('Q4_K_M');
    expect(p.ctx).toBe(262144);
    expect(p.slots).toBe(2);
    expect(p.vision).toBe(true);
    expect(occKvLabel(p.kv)).toBe('K q8_0 / V q8_0');
  });

  it('NInfer : artefact positionnel + --kv-dtype + --max-context', () => {
    const p = occParseProc('/home/gab/ninfer/ninfer-serve /home/gab/ninfer/qwen38-unc-iq4xs.ninfer --max-context 262144 --kv-dtype rk4v4');
    expect(p.engine).toBe('ninfer');
    expect(p.model).toBe('qwen38-unc-iq4xs.ninfer');
    expect(p.quant).toBe('IQ4_XS');
    expect(p.ctx).toBe(262144);
    expect(p.slots).toBe(1);
    expect(occKvLabel(p.kv)).toBe('rk4v4');
  });

  it('plusieurs lignes : garde celle d un serveur, ignore un process quelconque', () => {
    const p = occParseProc('python3 /usr/bin/truc --port 1\n' + MARIE_PS);
    expect(p.engine).toBe('llama');
  });

  it('aucun serveur d inférence → null (jamais de faux positif)', () => {
    expect(occParseProc('bash -lc ls')).toBeNull();
    expect(occParseProc('')).toBeNull();
    expect(occParseProc(null)).toBeNull();
  });
});

describe('cache KV (occKvFromText / labels)', () => {
  it('llama.cpp -ctk/-ctv + drafter -ctkd/-ctvd', () => {
    const kv = occKvFromText('llama-server -ctk q8_0 -ctv q4_0 -ctkd q4_0 -ctvd q4_0');
    expect(occKvLabel(kv)).toBe('K q8_0 / V q4_0');
    expect(occKvDraftLabel(kv)).toBe('q4_0/q4_0');
  });

  it('--cache-type-k/--cache-type-v (formes longues)', () => {
    expect(occKvLabel(occKvFromText('llama-server --cache-type-k q8_0 --cache-type-v q8_0'))).toBe('K q8_0 / V q8_0');
  });

  it('NInfer --kv-dtype', () => {
    expect(occKvLabel(occKvFromText('ninfer-serve x.ninfer --kv-dtype rk4v4'))).toBe('rk4v4');
  });

  it('drafter seul → pas de cache KV principal (mais drafter lisible)', () => {
    const kv = occKvFromText('llama-server -ctkd q4_0 -ctvd q4_0');
    expect(occKvLabel(kv)).toBeNull();
    expect(occKvDraftLabel(kv)).toBe('q4_0/q4_0');
  });

  it('absent → null (l affichage dira « ? », aucune valeur inventée)', () => {
    expect(occKvFromText('llama-server -m x.gguf')).toBeNull();
    expect(occKvLabel(null)).toBeNull();
    expect(occKvDraftLabel(null)).toBeNull();
  });
});

describe('occQuantFromCmdline / occCmdlineModel', () => {
  it('poids lus sur l argument du modèle uniquement', () => {
    expect(occQuantFromCmdline('llama-server -m /m/Swift-1.5-Qwen3.8-27B-Q4_K_M.gguf -ctkd q4_0')).toBe('Q4_K_M');
    expect(occQuantFromCmdline('llama-server -m /m/foo-NVFP4.gguf')).toBe('NVFP4');
    expect(occQuantFromCmdline('/opt/strata/serve/server.py /opt/strata/strata-unsloth-ud-q4_k_xl.json')).toBe('Q4_K_XL');
  });

  it('un drafter quantifié ne devient pas la quant des poids', () => {
    // --spec-draft-model n est pas -m : on ne doit pas le prendre pour le modèle servi.
    expect(occCmdlineModel('llama-server -m /m/main.gguf --spec-draft-model /m/draft-Q4_0.gguf')).toBe('main.gguf');
  });
});

// ─── Strata Windows (.224) : plusieurs processus cohabitent ──────────────────
// Relevé réel (30/11/2026, Get-CimInstance) : strata.exe --serve charge le
// modèle, strata-vision.exe est un worker, et OpenWhispr fait tourner un
// llama-server CPU sur 8221. Le serveur de la carte EST strata.exe.
const STRATA_SERVE = '26160 C:\\llm\\strata\\engine\\strata.exe --serve --pack C:\\models\\Strata-data\\packs\\unsloth-ud-q4_k_xl'
  + ' --native C:\\models\\Strata-data\\models\\unsloth-UD-Q4_K_XL\\Qwen3.8-Flash-Next-UD-Q4_K_XL-00001-of-00004.gguf'
  + ' --expert-profile C:\\llm\\strata\\data\\expert-profile.bin --spec 4 --mtp C:\\models\\Strata-data\\mtp\\rt'
  + ' --max-context 262144 --kv int8 --kv-resident 32768 --vision --layer-split auto';
const STRATA_VISION = '28692 C:\\llm\\strata\\engine\\strata-vision.exe --mmproj C:\\models\\Strata-data\\models\\mmproj-Qwen3.8-Flash-Next-BF16.gguf'
  + ' --model C:\\models\\Strata-data\\models\\unsloth-UD-Q4_K_XL\\Qwen3.8-Flash-Next-UD-Q4_K_XL-00001-of-00004.gguf --gpu --max-tokens 1024';
const OPENWHISPR_LLAMA = '38628 E:\\OpenWhispr\\resources\\bin\\llama-server-win32-x64-cpu.exe'
  + ' --model C:\\Users\\Gabriel\\.cache\\openwhispr\\models\\Qwen_Qwen3.5-2B-Q4_K_M.gguf'
  + ' --host 127.0.0.1 --port 8221 --threads 4 --ctx-size 16384 --jinja';

describe('Strata sous Windows — choisir le processus qui SERT', () => {
  it('3 processus → strata.exe --serve (pas vision, pas llama 8221)', () => {
    const p = occParseProc([STRATA_VISION, STRATA_SERVE, OPENWHISPR_LLAMA].join('\n'));
    expect(p.engine).toBe('strata');
    expect(p.model).toBe('Qwen3.8-Flash-Next-UD-Q4_K_XL.gguf');   // --native, suffixe de shard retiré
    expect(p.quant).toBe('Q4_K_XL');                              // --pack unsloth-ud-q4_k_xl
    expect(p.ctx).toBe(262144);                                   // --max-context
    expect(occKvLabel(p.kv)).toBe('int8');                        // --kv int8 (pas --kv-resident)
    expect(p.vision).toBe(true);
    expect(p.slots).toBe(1);
  });

  it('l ordre des lignes ne change pas le choix (le premier n est pas forcément le bon)', () => {
    const p = occParseProc([OPENWHISPR_LLAMA, STRATA_SERVE, STRATA_VISION].join('\n'));
    expect(p.engine).toBe('strata');
    expect(p.ctx).toBe(262144);
    expect(occKvLabel(p.kv)).toBe('int8');
  });

  it('un chemin « basalt » en argument ne change pas le moteur (strata.exe sert)', () => {
    expect(occDetectEngineFromCmdline(
      'C:\\llm\\strata\\.venv\\Scripts\\python.exe C:\\llm\\strata\\serve\\server.py C:\\llm\\basalt-run\\strata-lowmem.json', null))
      .toBe('strata');
    const p = occParseProc('python.exe C:\\llm\\strata\\serve\\server.py C:\\llm\\basalt-run\\strata-lowmem.json');
    expect(p.engine).toBe('strata');
  });

  it('Basalt qui sert reste Basalt', () => {
    const p = occParseProc('4242 C:\\llm\\basalt\\basalt.exe --serve --model C:\\models\\M-Q4_K_M.gguf --port 8080');
    expect(p.engine).toBe('basalt');
    expect(p.model).toBe('M-Q4_K_M.gguf');
    expect(p.quant).toBe('Q4_K_M');
  });
});

describe('occCardState — état honnête', () => {
  it('processus vivant + HTTP muet = en démarrage, jamais arrêté', () => {
    expect(occCardState(false, true, true)).toBe('starting');
    expect(occCardState(false, true, false)).toBe('starting');
  });
  it('HTTP répond = en ligne ; aucun processus = arrêté/hors ligne', () => {
    expect(occCardState(true, true, true)).toBe('online');
    expect(occCardState(false, false, true)).toBe('stopped');
    expect(occCardState(false, false, false)).toBe('offline');
  });
});

// Débit t/s déduit de /slots (llama.cpp ne publie aucun `tokens_per_s`) — 04/12/2026.
describe('occDecodedOf', () => {
  it('extrait id_task + n_decoded du slot en traitement', () => {
    const d = occDecodedOfSlots([{ id: 0, is_processing: true, id_task: 42, next_token: [{ n_decoded: 120 }] }]);
    expect(d).toEqual({ task: 42, n: 120 });
  });
  it('slot libre : garde le compteur de la derniere tache', () => {
    const d = occDecodedOfSlots([{ id: 0, is_processing: false, id_task: 7, next_token: [{ n_decoded: 300 }] }]);
    expect(d).toEqual({ task: 7, n: 300 });
  });
  it('sans next_token exploitable → null', () => {
    expect(occDecodedOfSlots([{ id: 0, is_processing: true }])).toBeNull();
    expect(occDecodedOfSlots(null)).toBeNull();
    expect(occDecodedOfSlots([{ next_token: [{ n_decoded: 'x' }] }])).toBeNull();
  });
});

describe('occTpsFromDecoded', () => {
  it('meme tache, 2,5 s, +100 tokens → 40 t/s', () => {
    expect(occTpsFromDecoded({ task: 1, n: 100, t: 1000 }, { task: 1, n: 200, t: 3500 })).toBe(40);
  });
  it('tache differente → null (compteur remis a zero)', () => {
    expect(occTpsFromDecoded({ task: 1, n: 900, t: 0 }, { task: 2, n: 10, t: 3000 })).toBeNull();
  });
  it('fenetre trop longue → null (l inactivite serait comptee comme du calcul)', () => {
    expect(occTpsFromDecoded({ task: 1, n: 0, t: 0 }, { task: 1, n: 25, t: 60000 })).toBeNull();
  });
  it('compteur qui ne bouge pas → null (pas de generation)', () => {
    expect(occTpsFromDecoded({ task: 1, n: 50, t: 0 }, { task: 1, n: 50, t: 3000 })).toBeNull();
  });
  it('valeur aberrante (>1000 t/s) rejetee', () => {
    expect(occTpsFromDecoded({ task: 1, n: 0, t: 0 }, { task: 1, n: 5000, t: 1000 })).toBeNull();
  });
  it('borne personnalisee respectee', () => {
    expect(occTpsFromDecoded({ task: 1, n: 0, t: 0 }, { task: 1, n: 50, t: 10000 }, 12000)).toBe(5);
    expect(occTpsFromDecoded({ task: 1, n: 0, t: 0 }, { task: 1, n: 50, t: 10000 }, 5000)).toBeNull();
  });
});
