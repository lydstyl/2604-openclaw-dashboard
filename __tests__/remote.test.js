// Tests unitaires — lib/remote.js
// Commandes distantes de la carte .224 (dual-boot Windows / Pop OS).
// Bug couvert : sous Windows (compte SSH `Gabriel`, PowerShell) les 4 boutons
// de la carte échouaient — tout le code supposait `gab@` + POSIX.
import { describe, it, expect } from 'vitest';
import {
  GABRIEL_HOST, GABRIEL_TARGETS, OS_MARKER, sshTarget, sshArgs, parseGabrielProbe,
  WIN_START_SCRIPTS, windowsKillScript, windowsKillResult,
  windowsStartScript, windowsStartResult, windowsWaitScript, windowsWaitResult,
  windowsShutdownScript, windowsShutdownResult, psSingle,
} from '../lib/remote.js';

describe('cibles SSH dual-boot', () => {
  it('essaie Gabriel (Windows) d’abord, puis gab (Pop OS)', () => {
    expect(GABRIEL_TARGETS).toEqual([
      { user: 'Gabriel', os: 'windows' },
      { user: 'gab', os: 'linux' },
    ]);
  });

  it('sshTarget inclut le compte, l’hôte et les options non interactives', () => {
    const cmd = sshTarget('Gabriel');
    expect(cmd).toContain('Gabriel@' + GABRIEL_HOST);
    expect(cmd).toContain('BatchMode=yes');
    expect(cmd).toContain('ConnectTimeout=6');
    // known_hosts est monté en lecture seule dans le conteneur : on ne l'écrit pas.
    expect(cmd).toContain('UserKnownHostsFile=/dev/null');
    // Clé explicite obligatoire (conteneur uid 1000, pas de ~/.ssh/id_ed25519).
    expect(cmd).toContain('-i /opt/ssh/id_ed25519');
  });

  it('sshArgs renvoie un argv (pas une chaîne shell)', () => {
    const a = sshArgs('gab', ['echo', OS_MARKER]);
    expect(a[a.length - 1]).toBe(OS_MARKER);
    expect(a).toContain('gab@' + GABRIEL_HOST);
    expect(a[0]).toBe('-o');
  });

  it('parseGabrielProbe : marqueur présent → OS du compte', () => {
    expect(parseGabrielProbe('Gabriel', 0, OS_MARKER + '\r\n')).toEqual({ user: 'Gabriel', os: 'windows' });
    expect(parseGabrielProbe('gab', 0, OS_MARKER + '\n')).toEqual({ user: 'gab', os: 'linux' });
  });

  it('parseGabrielProbe : échec SSH ou sortie sans marqueur → null', () => {
    expect(parseGabrielProbe('gab', 255, '')).toBeNull();
    expect(parseGabrielProbe('gab', 0, 'Permission denied')).toBeNull();
    expect(parseGabrielProbe('inconnu', 0, OS_MARKER)).toBeNull();
  });
});

describe('windowsKillScript', () => {
  const s = windowsKillScript(8080);

  it('cible les TROIS moteurs de .224 + python serve/server.py', () => {
    expect(s).toContain('basalt');
    expect(s).toContain('strata');
    expect(s).toContain('llama-server');
    expect(s).toContain('serve[\\\\/]server\\.py');
    expect(s).toContain('basalt.*serve');
  });

  it('ne tue JAMAIS python.exe en aveugle', () => {
    expect(s).not.toContain('taskkill /IM python');
    expect(s).not.toContain('taskkill /F /IM python');
    expect(s).not.toContain('Stop-Process -Name python');
  });

  it('vérifie le port 8080 avant de conclure', () => {
    expect(s).toContain('Net.Sockets.TcpClient');
    expect(s).toContain('"127.0.0.1", 8080');
    expect(s).toContain('STOPPED');
    expect(s).toContain('STILL_UP');
  });
});

describe('windowsKillResult', () => {
  it('STOPPED avec PIDs tués → ok', () => {
    const r = windowsKillResult('KILL 11928 python.exe\nKILL 19764 python.exe\nSTOPPED\n');
    expect(r.ok).toBe(true);
    expect(r.state).toBe('stopped');
    expect(r.killed).toEqual([
      { pid: 11928, name: 'python.exe' },
      { pid: 19764, name: 'python.exe' },
    ]);
    expect(r.result).toContain('python.exe PID 11928');
  });

  it('NONE (aucun moteur) → ok, déjà arrêté', () => {
    const r = windowsKillResult('NONE\r\nSTOPPED\r\n');
    expect(r.ok).toBe(true);
    expect(r.result).toContain('Aucun moteur');
  });

  it('STILL_UP → échec honnête', () => {
    const r = windowsKillResult('KILL 1 basalt.exe\nSTILL_UP\n');
    expect(r.ok).toBe(false);
    expect(r.state).toBe('running');
    expect(r.error).toContain('NON confirme');
  });

  it('sortie inconnue → échec, jamais un faux succès', () => {
    const r = windowsKillResult('PS C:\\Users\\Gabriel> ');
    expect(r.ok).toBe(false);
    expect(r.state).toBe('unknown');
  });
});

describe('windowsStartScript', () => {
  it('Basalt → start-basalt.bat', () => {
    const s = windowsStartScript('basalt');
    expect(s).toContain('start-basalt.bat');
    expect(s).toContain('Start-Process');
    expect(s).toContain('LAUNCHED');
  });

  it('Strata → start-nogui.bat', () => {
    expect(windowsStartScript('strata')).toContain('start-nogui.bat');
  });

  it('llama.cpp → launch-server.ps1 lancé via powershell -File', () => {
    const s = windowsStartScript('llama');
    expect(s).toContain('launch-server.ps1');
    expect(s).toContain('-File');
  });

  it('moteur inconnu → repli Strata', () => {
    expect(windowsStartScript('tensorrt')).toContain(WIN_START_SCRIPTS.strata);
  });
});

describe('windowsStartResult / windowsWaitResult / windowsShutdownResult', () => {
  it('LAUNCHED → ok', () => {
    const r = windowsStartResult('basalt', 'LAUNCHED C:\\llm\\basalt-run\\start-basalt.bat');
    expect(r.ok).toBe(true);
    expect(r.engine).toBe('basalt');
  });

  it('MISSING → erreur explicite', () => {
    const r = windowsStartResult('basalt', 'MISSING C:\\llm\\basalt-run\\start-basalt.bat');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('absent');
  });

  it('READY / LOADING / DOWN', () => {
    expect(windowsWaitResult('READY\n').state).toBe('running');
    expect(windowsWaitResult('LOADING\n').state).toBe('starting');
    expect(windowsWaitResult('DOWN\n').ok).toBe(false);
  });

  it('extinction planifiée', () => {
    expect(windowsShutdownResult('SHUTDOWN_SCHEDULED').ok).toBe(true);
    expect(windowsShutdownScript()).toContain('shutdown.exe /s /t 5 /f');
    expect(windowsShutdownResult('').ok).toBe(false);
  });
});

describe('scripts Windows : une seule ligne (PowerShell 5.1 stdin)', () => {
  // Windows PowerShell 5.1 exécute `-Command -` LIGNE PAR LIGNE : un bloc
  // `else {` réparti sur 2 lignes est ignoré en silence (sortie vide). Tous les
  // scripts envoyés par stdin doivent donc tenir sur une seule ligne.
  it('kill / start / wait / shutdown sans aucun saut de ligne', () => {
    [windowsKillScript(8080), windowsStartScript('basalt'), windowsStartScript('strata'),
     windowsStartScript('llama'), windowsWaitScript(8080, 3), windowsShutdownScript()]
      .forEach((s) => {
        expect(s).not.toContain('\n');
        expect(s).not.toContain('\r');
      });
  });
});

describe('psSingle', () => {
  it('échappe les apostrophes pour un littéral PowerShell', () => {
    expect(psSingle("C:\\l'été")).toBe("'C:\\l''été'");
  });
});
