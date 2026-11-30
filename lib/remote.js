// lib/remote.js — commandes distantes pour les machines des cartes PC.
//
// Le .224 (PC Gabriel) est en DUAL-BOOT : sous Windows le compte SSH est
// `Gabriel` (pas `gab`) et les commandes sont PowerShell/cmd ; sous Pop OS le
// compte est `gab` et tout est POSIX. Les 4 boutons de la carte (Lancer /
// Kill / Arrêt soft / Éteindre) supposaient Linux : sous Windows ils
// échouaient tous. Ce module construit les commandes selon l'OS détecté.
//
// ⚠️ Les scripts Windows sont envoyés sur STDIN (`powershell -Command -`) et
// doivent tenir sur UNE SEULE LIGNE : Windows PowerShell 5.1 exécute l'entrée
// stdin LIGNE PAR LIGNE ; un bloc `else {` réparti sur plusieurs lignes est
// ignoré en silence (sortie vide, aucune erreur). D'où le join('; ') et les
// accolades toujours fermées dans la même ligne.
//
// Logique pure (aucune I/O) : index.js exécute, ce module décrit.

const GABRIEL_HOST = '192.168.3.224';

// Options communes. UserKnownHostsFile=/dev/null + LogLevel=ERROR : le
// conteneur monte known_hosts en lecture seule, OpenSSH écrivait sinon
// « Failed to add the host to the list of known hosts » sur STDOUT et
// polluait la sortie analysée.
const SSH_OPTS = [
  '-o', 'BatchMode=yes',
  '-o', 'StrictHostKeyChecking=no',
  '-o', 'UserKnownHostsFile=/dev/null',
  '-o', 'LogLevel=ERROR',
  '-o', 'ConnectTimeout=6',
];
const SSH_OPTS_STR = SSH_OPTS.join(' ');

// Ordre : Windows d'abord (compte Gabriel), puis Pop OS (compte gab).
// Le compte n'existe que sur SON OS → un `echo` réussi identifie l'OS.
const GABRIEL_TARGETS = [
  { user: 'Gabriel', os: 'windows' },
  { user: 'gab', os: 'linux' },
];

function sshTarget(user, host, optsStr) {
  return 'ssh ' + (optsStr || SSH_OPTS_STR) + ' ' + user + '@' + (host || GABRIEL_HOST);
}

function sshArgs(user, remoteArgs, host) {
  return SSH_OPTS.concat([user + '@' + (host || GABRIEL_HOST)], remoteArgs || []);
}

// Marqueur unique : évite de confondre un « OK » d'un mot de passe/banner.
const OS_MARKER = '__DASH_OS__';

function parseGabrielProbe(user, rc, stdout) {
  if (rc !== 0 || !stdout || stdout.indexOf(OS_MARKER) === -1) return null;
  const t = GABRIEL_TARGETS.find((x) => x.user === user);
  return t ? { user: t.user, os: t.os } : null;
}

// ─── Windows : scripts PowerShell (une seule ligne, cf. en-tête) ───────────
// Ce n'est PAS le wrapper -EncodedCommand que le ML de Defender voit comme un
// dropper, et pas de scp : le script passe par stdin et tient sur une ligne.
const WIN_MATCH_ENGINE =
  '$_.Name -match "^(basalt|basalt-vision|strata|strata-vision|llama-server)\\.exe$" -or ' +
  '($_.Name -eq "python.exe" -and $_.CommandLine -match "serve[\\\\/]server\\.py|basalt.*serve")';

function windowsPortCheck(port) {
  return 'function PortOpen { $c = New-Object Net.Sockets.TcpClient; try { ' +
    '$t = $c.ConnectAsync("127.0.0.1", ' + (port || 8080) + '); ' +
    'if ($t.Wait(800) -and $c.Connected) { return $true }; return $false } ' +
    'catch { return $false } finally { $c.Close() } }';
}

// Tue UNIQUEMENT un moteur LLM identifié (nom exact ou python dont la ligne de
// commande contient serve/server.py / basalt serve). Jamais `taskkill /IM
// python.exe` en aveugle : ça tuerait d'autres scripts Python de la machine.
function windowsKillScript(port) {
  const p = port || 8080;
  return [
    '$ErrorActionPreference = "SilentlyContinue"',
    'function LlmProcs { @(Get-CimInstance Win32_Process | Where-Object { ' + WIN_MATCH_ENGINE + ' }) }',
    windowsPortCheck(p),
    '$procs = LlmProcs',
    'if ($procs.Count -eq 0) { Write-Output "NONE" } else { foreach ($pr in $procs) { Write-Output ("KILL " + $pr.ProcessId + " " + $pr.Name); Stop-Process -Id $pr.ProcessId -Force } }',
    'for ($i = 0; $i -lt 20; $i++) { Start-Sleep -Milliseconds 500; if ((LlmProcs).Count -eq 0 -and -not (PortOpen)) { Write-Output "STOPPED"; exit 0 } }',
    'Write-Output "STILL_UP"',
  ].join('; ');
}

function windowsKillResult(stdout) {
  const out = String(stdout || '');
  const killed = [];
  out.split(/\r?\n/).forEach((ln) => {
    const m = ln.match(/^KILL\s+(\d+)\s+(\S+)/);
    if (m) killed.push({ pid: Number(m[1]), name: m[2] });
  });
  if (/\bNONE\b/.test(out)) {
    return { ok: true, state: 'stopped', killed: [],
      result: 'Aucun moteur LLM en cours sur 192.168.3.224 (Windows) — port 8080 muet' };
  }
  if (/STOPPED/.test(out)) {
    return { ok: true, state: 'stopped', killed: killed,
      result: 'LLM arrete' + (killed.length ? ' (' + killed.map((k) => k.name + ' PID ' + k.pid).join(', ') + ')' : ' — deja arrete') + ' — port 8080 muet sur 192.168.3.224' };
  }
  if (/STILL_UP/.test(out)) {
    return { ok: false, state: 'running', killed: killed,
      error: 'Le port 8080 repond encore sur 192.168.3.224 apres arret des moteurs (basalt/strata/llama-server) — arret NON confirme.' };
  }
  return { ok: false, state: 'unknown', killed: killed,
    error: 'Reponse inattendue du kill Windows : ' + out.slice(0, 160) };
}

// Scripts de demarrage par moteur (les trois cohabitent sur .224).
const WIN_START_SCRIPTS = {
  basalt: 'C:\\llm\\basalt-run\\start-basalt.bat',
  strata: 'C:\\llm\\strata\\start-nogui.bat',
  llama: 'C:\\Users\\Gabriel\\launch-server.ps1',
};

function windowsStartScript(engine) {
  const key = WIN_START_SCRIPTS[engine] ? engine : 'strata';
  const path = WIN_START_SCRIPTS[key];
  return [
    '$p = ' + psSingle(path),
    'if (-not (Test-Path $p)) { Write-Output ("MISSING " + $p); exit 2 }',
    'if ($p -like "*.ps1") { Start-Process -FilePath "powershell.exe" -ArgumentList "-NoProfile","-ExecutionPolicy","Bypass","-File",$p -WindowStyle Hidden } else { Start-Process -FilePath $p -WindowStyle Hidden }',
    'Write-Output ("LAUNCHED " + $p)',
  ].join('; ');
}

function windowsStartResult(engine, stdout) {
  const out = String(stdout || '');
  const key = WIN_START_SCRIPTS[engine] ? engine : 'strata';
  if (/MISSING/.test(out)) {
    return { ok: false, error: 'Script de demarrage absent sous Windows : ' + WIN_START_SCRIPTS[key] };
  }
  if (/LAUNCHED/.test(out)) {
    return { ok: true, engine: key, result: 'Demarrage lance sous Windows (' + key + ') — verification du port 8080 en cours' };
  }
  return { ok: false, error: 'Demarrage Windows non confirme : ' + out.slice(0, 160) };
}

// Attend que le port réponde (READY) ou qu'un process moteur existe (LOADING).
function windowsWaitScript(port, attempts) {
  const n = attempts || 20;
  return [
    windowsPortCheck(port || 8080),
    '$seen = $false',
    'for ($i = 0; $i -lt ' + n + '; $i++) { if (PortOpen) { Write-Output "READY"; exit 0 }; $procs = @(Get-CimInstance Win32_Process | Where-Object { ' + WIN_MATCH_ENGINE + ' }); if ($procs.Count -gt 0) { $seen = $true }; Start-Sleep -Seconds 1 }',
    'if ($seen) { Write-Output "LOADING" } else { Write-Output "DOWN" }',
  ].join('; ');
}

function windowsWaitResult(stdout) {
  const out = String(stdout || '');
  if (/READY/.test(out)) return { ok: true, state: 'running', result: 'Demarre — le port 8080 repond sous Windows' };
  if (/LOADING/.test(out)) return { ok: true, state: 'starting', result: 'Processus LLM lance — modele en chargement (port pas encore pret)' };
  return { ok: false, error: "Le LLM n'a pas demarre sous Windows (aucun process basalt / strata / llama-server, port 8080 muet)." };
}

function windowsShutdownScript() {
  return '& shutdown.exe /s /t 5 /f; Write-Output "SHUTDOWN_SCHEDULED"';
}

function windowsShutdownResult(stdout) {
  if (/SHUTDOWN_SCHEDULED/.test(String(stdout || ''))) {
    return { ok: true, result: 'Extinction planifiee sous Windows (5 s)' };
  }
  return { ok: false, error: 'Extinction Windows non confirmee' };
}

// Échappe une chaîne pour un littéral PowerShell entre apostrophes.
function psSingle(s) {
  return "'" + String(s).replace(/'/g, "''") + "'";
}

module.exports = {
  GABRIEL_HOST, SSH_OPTS, SSH_OPTS_STR, GABRIEL_TARGETS, OS_MARKER,
  sshTarget, sshArgs, parseGabrielProbe,
  WIN_START_SCRIPTS, windowsKillScript, windowsKillResult,
  windowsStartScript, windowsStartResult, windowsWaitScript, windowsWaitResult,
  windowsShutdownScript, windowsShutdownResult, psSingle,
};
