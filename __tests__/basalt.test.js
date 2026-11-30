// Tests — Basalt sur le .224 (Windows + Pop OS) : reconnaissance du moteur,
// lecture de la config (pack, kv, max-context, parallel) et boutons Lancer/Arrêter.
//
// Bug couvert : Basalt ne met NI le pack NI le cache KV dans sa ligne de commande
// (`basalt.exe serve --config …`), donc la carte ne pouvait afficher que
// « moteur Basalt » sans modèle, sans quantification, sans KV, sans contexte.
// Et le bouton de démarrage Windows passait par Start-Process, tué avec la session
// SSH : aucune confirmation possible.
import { describe, it, expect } from 'vitest';
import {
  occDetectEngineFromCmdline, occParseProc, occBasaltConfigFields, occBasaltApply,
  occSplitProcOutput, occQuantFromText, occQuantFromBasaltName, occPickModelName, occPickQuant,
  occKvLabel, occQuantFromCmdline,
} from '../lib/occ.js';
import { mergeCardLlm } from '../lib/pc-llm.js';
import {
  windowsDetachedScript, windowsDetachedResult, linuxBasaltStartCmd, linuxBasaltStopCmd,
  windowsProcScript, linuxProcScript, WIN_BASALT_START, WIN_BASALT_STOP,
} from '../lib/remote.js';

// Configs RÉELLES de C:\llm\basalt-run (relevées sur .224, 30/11/2026).
const CFG_WIN = {
  version: 2,
  models: [{
    model: 'E:/basalt-pack/Qwen3.8-FN-NVFP4-DQ6_K.basalt',
    alias: 'qwen3.8-flash-next-nvfp4-dq6_k-basalt-1gpu',
    gpu: '1',
    'max-context': 262144,
    kv: 'int8',
    parallel: 1,
    vision: 1,
  }],
  engine: { 'resident-experts': true, 'ram-reserve-mib': 4096, 'vram-reserve-mib': 700 },
  server: { host: '0.0.0.0', port: 8080 },
};

const BASALT_EXE_CMD = '9012 basalt.exe serve --config C:\\llm\\basalt-run\\basalt_config_1gpu.json ' +
  '--python C:\\llm\\basalt-v0.6.0-windows-x64\\.venv\\Scripts\\python.exe';

const BASALT_PY_CMD = '12888 C:\\llm\\basalt-v0.6.0-windows-x64\\.venv\\Scripts\\python.exe ' +
  'C:\\llm\\basalt-v0.6.0-windows-x64\\serve\\server.py ' +
  '--engine-bin C:\\llm\\basalt-v0.6.0-windows-x64\\bin\\basalt.exe ' +
  '--model E:/basalt-pack/Qwen3.8-FN-NVFP4-DQ6_K.basalt --port 8080';

const STRATA_CMD = '24780 strata.exe C:\\llm\\strata\\engine\\strata.exe --serve ' +
  '--pack C:\\models\\Strata-data\\packs\\unsloth-ud-q4_k_xl ' +
  '--native C:\\models\\Strata-data\\models\\x\\Qwen3.8-Flash-Next-UD-Q4_K_XL-00001-of-00004.gguf ' +
  '--max-context 262144 --kv int8 --port 8080';

describe('détection du moteur Basalt', () => {
  it('basalt.exe serve --config → basalt', () => {
    expect(occDetectEngineFromCmdline(BASALT_EXE_CMD, null)).toBe('basalt');
  });

  it('python serve/server.py --engine-bin …basalt.exe → basalt', () => {
    expect(occDetectEngineFromCmdline(BASALT_PY_CMD, null)).toBe('basalt');
  });

  it('un Strata dont les arguments citent un chemin « basalt » reste Strata', () => {
    expect(occDetectEngineFromCmdline(STRATA_CMD, null)).toBe('strata');
    const p = occParseProc(STRATA_CMD);
    expect(p.engine).toBe('strata');
    expect(p.quant).toBe('Q4_K_XL');
    expect(p.ctx).toBe(262144);
  });

  it('sous Pop OS, le binaire dans ~/llm/basalt/…/bin est reconnu', () => {
    expect(occDetectEngineFromCmdline(
      '/home/gab/llm/basalt/basalt-v0.6.0-linux-x64/bin/basalt serve --config /home/gab/llm/basalt/basalt_config.json', null))
      .toBe('basalt');
  });
});

describe('quantification des packs .basalt', () => {
  it('UD-… (Unsloth Dynamic) est conservé en entier', () => {
    expect(occQuantFromBasaltName('Qwen3.8-FN-UD-Q4_K_XL.basalt')).toBe('UD-Q4_K_XL');
    expect(occQuantFromBasaltName('E:/basalt-pack/Qwen3.8-FN-UD-Q4_K_XL-local.basalt')).toBe('UD-Q4_K_XL');
  });

  it('NVFP4 + experts DQ ne se réduisent pas à Q6_K', () => {
    expect(occQuantFromBasaltName('Qwen3.8-FN-NVFP4-DQ6_K.basalt')).toBe('NVFP4-DQ6_K');
    expect(occQuantFromBasaltName('modele-DQ6_K.basalt')).toBe('DQ6_K');
  });

  it('les quantifications llama.cpp/NInfer existantes ne changent pas', () => {
    expect(occQuantFromText('Swift-1.5-Qwen3.8-27B-Q4_K_M.gguf')).toBe('Q4_K_M');
    expect(occQuantFromText('qwen38-unc-iq4xs.ninfer')).toBe('IQ4_XS');
    expect(occQuantFromText('modele-Q8_0.gguf')).toBe('Q8_0');
    // Strata (.gguf unsloth-ud-…) garde son affichage historique : la règle UD-
    // ne s'applique QU'aux packs .basalt.
    expect(occQuantFromText('unsloth-ud-q4_k_xl')).toBe('Q4_K_XL');
    expect(occQuantFromBasaltName('unsloth-ud-q4_k_xl')).toBe('Q4_K_XL');
  });

  it('la cmdline Basalt seule ne fabrique aucune quantification', () => {
    expect(occQuantFromCmdline(BASALT_EXE_CMD)).toBeNull();
  });
});

describe('config Basalt → champs de la carte', () => {
  it('lit pack, modèle, quant, kv, contexte, slots et port', () => {
    const c = occBasaltConfigFields(JSON.stringify(CFG_WIN));
    expect(c.pack).toBe('E:/basalt-pack/Qwen3.8-FN-NVFP4-DQ6_K.basalt');
    expect(c.model).toBe('Qwen3.8-FN-NVFP4-DQ6_K.basalt');
    expect(c.quant).toBe('NVFP4-DQ6_K');
    expect(c.kv).toBe('int8');
    expect(c.ctx).toBe(262144);
    expect(c.slots).toBe(1);
    expect(c.port).toBe(8080);
    expect(c.alias).toBe('qwen3.8-flash-next-nvfp4-dq6_k-basalt-1gpu');
  });

  it('accepte un JSON déjà parsé et les clés à soulignés', () => {
    const c = occBasaltConfigFields({
      models: [{ model: '/packs/X-UD-Q4_K_XL.basalt', max_context: '131072', parallel: 2, kv_dtype: 'NVFP4' }],
    });
    expect(c.ctx).toBe(131072);
    expect(c.slots).toBe(2);
    expect(c.kv).toBe('nvfp4');
    expect(c.quant).toBe('UD-Q4_K_XL');
    expect(c.port).toBeNull();       // absent → null, jamais inventé
  });

  it('JSON illisible → null (aucune valeur inventée)', () => {
    expect(occBasaltConfigFields('{ pas du json')).toBeNull();
    expect(occBasaltConfigFields(null)).toBeNull();
    expect(occBasaltConfigFields('[]')).toBeNull();
  });

  it('complète un relevé `basalt.exe serve --config` (qui ne dit rien du pack)', () => {
    const parsed = occParseProc(BASALT_EXE_CMD);
    expect(parsed.engine).toBe('basalt');
    expect(parsed.model).toBeNull();
    expect(parsed.ctx).toBeNull();
    const full = occBasaltApply(parsed, occBasaltConfigFields(JSON.stringify(CFG_WIN)));
    expect(full.engine).toBe('basalt');
    expect(full.model).toBe('Qwen3.8-FN-NVFP4-DQ6_K.basalt');
    expect(full.quant).toBe('NVFP4-DQ6_K');
    expect(occKvLabel(full.kv)).toBe('int8');
    expect(full.ctx).toBe(262144);
    expect(full.slots).toBe(1);
    expect(full.port).toBe(8080);
  });

  it('le processus python serve.server garde son --model et reçoit le kv du JSON', () => {
    const parsed = occParseProc(BASALT_PY_CMD);
    const full = occBasaltApply(parsed, occBasaltConfigFields(JSON.stringify(CFG_WIN)));
    expect(full.model).toBe('Qwen3.8-FN-NVFP4-DQ6_K.basalt');
    expect(full.quant).toBe('NVFP4-DQ6_K');
    expect(occKvLabel(full.kv)).toBe('int8');
    expect(full.ctx).toBe(262144);
    expect(full.port).toBe(8080);
  });

  it('la config ne remplace pas une valeur lue sur la ligne de commande', () => {
    const parsed = occParseProc(BASALT_PY_CMD + ' --parallel 2 --max-context 4096');
    const full = occBasaltApply(parsed, occBasaltConfigFields(JSON.stringify(CFG_WIN)));
    expect(full.slots).toBe(2);      // --parallel explicite gagne sur parallel:1
    expect(full.ctx).toBe(4096);     // --max-context explicite gagne sur 262144
  });
});

describe('sortie de sonde : BASALTCFG n’est pas un processus', () => {
  const out = [
    '9012 basalt.exe serve --config C:\\llm\\basalt-run\\basalt_config_1gpu.json --python C:\\llm\\basalt-v0.6.0-windows-x64\\.venv\\Scripts\\python.exe',
    'BASALTCFG ' + JSON.stringify(CFG_WIN),
  ].join('\r\n');

  it('sépare la config des lignes de processus', () => {
    const s = occSplitProcOutput(out);
    expect(s.configs.length).toBe(1);
    expect(s.procText).not.toContain('BASALTCFG');
    expect(s.procText).toContain('basalt.exe serve');
  });

  it('reconstruit la carte complète depuis la sortie brute', () => {
    const s = occSplitProcOutput(out);
    const parsed = occBasaltApply(occParseProc(s.procText), occBasaltConfigFields(s.configs[0]));
    expect(parsed.engine).toBe('basalt');
    expect(parsed.model).toBe('Qwen3.8-FN-NVFP4-DQ6_K.basalt');
    expect(parsed.quant).toBe('NVFP4-DQ6_K');
    expect(occKvLabel(parsed.kv)).toBe('int8');
    expect(parsed.ctx).toBe(262144);
  });

  it('un BASALTCFG vide ou bruité est ignoré', () => {
    const s = occSplitProcOutput('BASALTCFG\nBASALTCFG \r\n12345 basalt.exe serve --port 8080');
    expect(s.configs.length).toBe(0);
    expect(occParseProc(s.procText).engine).toBe('basalt');
  });
});

describe('nom de modèle /props Basalt', () => {
  it('préfère le PACK .basalt à l’alias libre du JSON', () => {
    expect(occPickModelName({
      model_alias: 'qwen3.8-flash-next-nvfp4-dq6_k-basalt-1gpu',
      model_path: 'E:/basalt-pack/Qwen3.8-FN-UD-Q4_K_XL-local.basalt',
    }, null)).toBe('Qwen3.8-FN-UD-Q4_K_XL-local.basalt');
  });

  it('la quant des poids suit le nom du pack', () => {
    const props = { model_alias: 'alias-libre', model_path: 'E:/basalt-pack/Qwen3.8-FN-UD-Q4_K_XL-local.basalt' };
    const name = occPickModelName(props, null);
    expect(occPickQuant(props, name, null)).toBe('UD-Q4_K_XL');
  });

  it('llama.cpp (model_alias = chemin complet) est inchangé', () => {
    expect(occPickModelName({ model_alias: '/models/x-M-Q4_K_M.gguf', model_path: '/models/x-M-Q4_K_M.gguf' }, null))
      .toBe('x-M-Q4_K_M.gguf');
  });
});

describe('carte .224 : Basalt ne mélange pas ses champs avec Strata', () => {
  const collector = {
    os: 'windows', cpu: 5, llm_status: 'active', llm_engine: 'Strata',
    llm_model: 'Qwen3.8-Flash-Next-UD-Q4_K_XL.gguf', llm_quant: 'Q4_K_XL',
    llm_ctx: 262144, llm_kv: 'int8', llm_slots_total: 1, llm_slots_used: 0, llm_busy: 0,
    llm_cmd: STRATA_CMD,
  };
  const node = {
    id: 'gabriel', state: 'online', engine: 'basalt', engine_src: 'probe',
    model: 'Qwen3.8-FN-UD-Q4_K_XL-local.basalt', quant: 'UD-Q4_K_XL', kv: 'int8',
    kv_draft: null, n_ctx: 262144, slots: 1, active: 0, busy: false, ctx_pct: 0,
  };

  it('moteur + modèle + quant + KV + contexte viennent de Basalt', () => {
    const out = mergeCardLlm(collector, node, null);
    expect(out.llm_engine).toBe('Basalt');
    expect(out.llm_model).toBe('Qwen3.8-FN-UD-Q4_K_XL-local.basalt');
    expect(out.llm_quant).toBe('UD-Q4_K_XL');
    expect(out.llm_kv).toBe('int8');
    expect(out.llm_ctx).toBe(262144);
    expect(out.llm_slots_total).toBe(1);
    expect(out.llm_source).toBe('occupancy');
  });

  it('le modèle Strata du collecteur n’est PAS réutilisé', () => {
    const out = mergeCardLlm(collector, { ...node, model: null, quant: null }, null);
    expect(out.llm_model).not.toContain('Flash-Next');
    expect(out.llm_quant).not.toBe('Q4_K_XL');
  });

  it('KV lu dans la config quand /props ne l’expose pas', () => {
    const proc = occBasaltApply(occParseProc(BASALT_EXE_CMD), occBasaltConfigFields(JSON.stringify(CFG_WIN)));
    const out = mergeCardLlm({ ...collector, llm_engine: 'Basalt' }, { ...node, kv: '?' }, proc);
    expect(out.llm_kv).toBe('int8');
    expect(out.llm_process_cmd).toContain('basalt.exe serve');
  });
});

describe('boutons Basalt — commandes distantes', () => {
  it('Windows : .bat détaché par Win32_Process.Create (survit à la session SSH)', () => {
    const s = windowsDetachedScript(WIN_BASALT_START);
    expect(s).toContain('start-basalt.bat');
    expect(s).toContain('[wmiclass]"Win32_Process"');
    expect(s).toContain('.Create($cmd)');
    expect(s).toContain('cmd.exe /c');
    expect(s).toContain('Test-Path');
    expect(s).toContain('MISSING');
    expect(s).toContain('LAUNCHED');
    // Repli si WMI refuse, avec fenêtre masquée.
    expect(s).toContain('-WindowStyle Hidden');
    // Jamais de kill aveugle.
    expect(s).not.toContain('taskkill');
  });

  it('Windows : arrêt = stop-basalt.bat, même mécanisme détaché', () => {
    expect(windowsDetachedScript(WIN_BASALT_STOP)).toContain('stop-basalt.bat');
  });

  it('Windows : résultat du lancement (jamais un faux succès)', () => {
    expect(windowsDetachedResult('start-basalt.bat', 'LAUNCHED 4242').ok).toBe(true);
    expect(windowsDetachedResult('start-basalt.bat', 'LAUNCHED 4242').pid).toBe(4242);
    expect(windowsDetachedResult('start-basalt.bat', 'LAUNCHED_FALLBACK C:\\x.bat').ok).toBe(true);
    const miss = windowsDetachedResult('start-basalt.bat', 'MISSING C:\\llm\\basalt-run\\start-basalt.bat');
    expect(miss.ok).toBe(false);
    expect(miss.error).toContain('start-basalt.bat');
    expect(windowsDetachedResult('stop-basalt.bat', 'CREATE_FAILED 8').ok).toBe(false);
    expect(windowsDetachedResult('start-basalt.bat', 'PS C:\\Users\\Gabriel>').ok).toBe(false);
  });

  it('Pop OS : démarrage détaché (setsid + nohup) du lanceur existant', () => {
    const c = linuxBasaltStartCmd();
    expect(c).toContain('setsid');
    expect(c).toContain('start-basalt-8080.sh');
    expect(c).toContain('/tmp/basalt-8080.log');
    expect(c).toContain('echo STARTED');
  });

  it('Pop OS : arrêt via le script attendu, repli prudent sinon', () => {
    const c = linuxBasaltStopCmd();
    expect(c).toContain('stop-basalt.sh');
    expect(c).toContain('pkill -x basalt');
    expect(c).toContain('STOP_FALLBACK');
    // ⛔ jamais `pkill -f basalt` : tuerait le shell qui l'exécute.
    expect(c).not.toMatch(/pkill -f ['"]?basalt['"]?(\s|$)/);
  });

  it('Pop OS : les motifs pkill ne matchent pas la commande elle-même', () => {
    const c = linuxBasaltStopCmd();
    const pats = [...c.matchAll(/pkill -f '([^']+)'/g)].map((m) => m[1]);
    expect(pats.length).toBeGreaterThan(0);
    for (const p of pats) {
      expect(new RegExp(p).test(c), 'motif auto-matchant : ' + p).toBe(false);
    }
    // …mais ils matchent bien le serveur Basalt réel (--config et --engine-bin).
    for (const p of pats) {
      expect(new RegExp(p).test('/usr/bin/python3 /opt/basalt/serve/server.py --engine-bin /opt/basalt/bin/basalt.exe --config /opt/basalt/basalt_config.json')).toBe(true);
    }
  });
});

describe('sondes de processus — config Basalt incluse', () => {
  it('Windows : la sonde lit --config et émet BASALTCFG', () => {
    const s = windowsProcScript();
    expect(s).toContain('BASALTCFG');
    expect(s).toContain('--config');
    expect(s).toContain("$_.Name -match '^basalt.*\\.exe$'");
    expect(s).toContain('Get-Content');
  });

  it('Pop OS : la sonde lit --config et émet BASALTCFG', () => {
    const s = linuxProcScript();
    expect(s).toContain('BASALTCFG');
    expect(s).toContain('--config');
    expect(s).toContain("sed -n");
  });

  it('Pop OS : le motif --config ne matche pas la ligne de commande du shell', () => {
    const s = linuxProcScript();
    const m = /grep -E '([^']*--config[^']*)'/.exec(s);
    expect(m).toBeTruthy();
    expect(new RegExp(m[1]).test(s)).toBe(false);
    expect(new RegExp(m[1]).test('python3 /opt/basalt/serve/server.py --config /opt/basalt/cfg.json')).toBe(true);
  });
});
