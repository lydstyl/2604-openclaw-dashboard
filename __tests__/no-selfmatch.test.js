// Tests de régression — auto-match des motifs `pgrep -f` / `grep -E` envoyés par SSH.
// Bug couvert (30/11/2026) : le script est passé en ARGUMENT de `bash -c` par SSH, donc
// son texte apparaît dans la ligne de commande du shell qui l'exécute. Un motif littéral
// (`pgrep -f serve/server.py`, `grep -E 'llama-server'`) matchait le shell lui-même :
//   - kill_llm → `alive()` toujours vrai → « arrêt NON confirmé » sur un PC sans LLM (43 s) ;
//   - start_llm → « processus lancé, en chargement » alors que rien ne tournait ;
//   - carte LLM → faux moteur/modèle déduits du shell.
// Règle : tout motif envoyé dans la commande distante doit être insensible à son propre texte.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const src = fs.readFileSync(path.join(process.cwd(), 'index.js'), 'utf8');

// Extrait le contenu d'une constante string (mono ou double quote, JS simple) d'index.js.
function extractConst(name) {
  const m = new RegExp('const ' + name + ' = ([\'"])([\\s\\S]*?)\\1;', 'm').exec(src);
  if (!m) throw new Error('constante introuvable : ' + name);
  return m[2];
}

describe('REMOTE_ALIVE_FN — ne se matche pas lui-même', () => {
  const alive = extractConst('REMOTE_ALIVE_FN');

  it('le motif de pgrep -f ne matche pas le script qui le contient', () => {
    const m = /pgrep -f \\?['"]([^'"\\]+)\\?['"]/.exec(alive);
    expect(m, 'aucun pgrep -f trouvé').toBeTruthy();
    expect(new RegExp(m[1]).test(alive)).toBe(false);
  });

  it('mais il matche bien un vrai serveur Strata', () => {
    const m = /pgrep -f \\?['"]([^'"\\]+)\\?['"]/.exec(alive);
    expect(new RegExp(m[1]).test('/usr/bin/python3 /opt/strata/serve/server.py --port 8080')).toBe(true);
  });

  it('couvre les trois moteurs (ninfer-serve, llama-server, serve/server.py)', () => {
    expect(alive).toContain('ninfer-serve');
    expect(alive).toContain('llama-server');
    expect(alive).toContain('serve/serve[r].py');
  });
});

describe('ENGINE_SSH_PS — la sonde de processus ne remonte pas le shell SSH', () => {
  const ps = extractConst('ENGINE_SSH_PS');
  const pattern = /grep -Ei '([^']+)'/.exec(ps)[1];
  const re = new RegExp(pattern, 'i');

  it('ne matche pas la commande elle-même', () => {
    expect(re.test(ps)).toBe(false);
  });

  it('matche les vraies lignes de commande des moteurs', () => {
    expect(re.test('/home/gab/llm/ninfer-serve --port 8080 --model x.gguf')).toBe(true);
    expect(re.test('/opt/build/llama-server -m /models/x.gguf --port 8080')).toBe(true);
    expect(re.test('python3 /opt/strata/serve/server.py --port 8080')).toBe(true);
  });
});
