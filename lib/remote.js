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
  // Clé EXPLICITE (durcissement 23/12/2026 : conteneur uid 1000, HOME=/home/node
  // sans ~/.ssh/id_ed25519 → sans -i, toute sonde SSH .224 = Permission denied
  // et le job de boot finit en « SSH injoignable après 300 s »).
  '-i', '/opt/ssh/id_ed25519',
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
// Lanceurs LLM sous Windows — relevés sur le disque C: le 10/12/2026 (dual-boot).
//   qwen4  : C:\llm\qwen4\start-qwen4.bat  (taskkill llama-server + start /MIN du serveur)
//   basalt : C:\llm\basalt-run\start-basalt.bat
const WIN_START_SCRIPTS = {
  qwen4: 'C:\\llm\\qwen4\\start-qwen4.bat',
  basalt: 'C:\\llm\\basalt-run\\start-basalt.bat',
  strata: 'C:\\llm\\strata\\start-nogui.bat',
  // ⚠️ « llama » = l'ANCIEN Qwen3.8-27B du 10/09/2026, PAS Qwen4. Ne pas l'utiliser
  // pour le mode qwen4 (alias qwen4-35b-a3b identique d'un OS à l'autre).
  llama: 'C:\\Users\\Gabriel\\launch-server.ps1',
};

// Chemin du lanceur Qwen4 sous Windows (utilisé avec windowsDetachedScript : le
// .bat fait un `start /MIN`, qui mourrait avec le Job Object de la session SSH).
const WIN_QWEN4_START = 'C:\\llm\\qwen4\\start-qwen4.bat';

// ─── Basalt : chemins connus des deux OS ────────────────────────────────────
// Windows (partage C:) : les .bat de Gabriel font tout (arrêt du moteur en place,
// PATH CUDA, log). Pop OS : le lanceur existe déjà ; le script d'arrêt est le
// pendant à écrire (cf. linuxBasaltStopCmd).
const BASALT_WIN_DIR = 'C:\\llm\\basalt-v0.6.0-windows-x64';
const WIN_BASALT_START = 'C:\\llm\\basalt-run\\start-basalt.bat';
const WIN_BASALT_STOP = 'C:\\llm\\basalt-run\\stop-basalt.bat';
const LINUX_BASALT_START = '$HOME/script/start-basalt-8080.sh';
const LINUX_BASALT_STOP = '$HOME/script/stop-basalt.sh';
const LINUX_BASALT_LOG = '/tmp/basalt-8080.log';

// Démarrage DÉTACHÉ d'un .bat sous Windows, via SSH.
// Pourquoi pas Start-Process seul : le sshd de Windows place la session dans un
// Job Object ; tout descendant encore vivant quand le shell PowerShell sort est
// tué avec le job — le .bat mourrait avec la connexion. Win32_Process.Create passe
// par le service WMI (hors job) : le processus survit à la session SSH et n'a
// aucune fenêtre (pas de Start-Process -WindowStyle Hidden nécessaire, on le met
// en repli si WMI refuse).
function windowsDetachedScript(batPath) {
  const path = batPath || WIN_BASALT_START;
  return [
    '$ErrorActionPreference = "Stop"',
    'function Say($m) { [Console]::Out.WriteLine($m) }',
    '$p = ' + psSingle(path),
    'if (-not (Test-Path -LiteralPath $p)) { Say ("MISSING " + $p); exit 2 }',
    '$cmd = \'cmd.exe /c ""\' + $p + \'""\'',
    '$ok = $false',
    'try { $r = ([wmiclass]"Win32_Process").Create($cmd); if ($r.ReturnValue -eq 0) { Say ("LAUNCHED " + $r.ProcessId); $ok = $true } else { Say ("CREATE_FAILED " + $r.ReturnValue) } } catch { Say ("CREATE_ERROR " + $_.Exception.Message) }',
    'if (-not $ok) { try { Start-Process -FilePath $p -WindowStyle Hidden; Say ("LAUNCHED_FALLBACK " + $p) } catch { Say ("FAILED " + $_.Exception.Message); exit 3 } }',
  ].join('; ');
}

// rv = 0 → LAUNCHED (PID du cmd.exe) ; retour non nul → repli Start-Process.
function windowsDetachedResult(label, stdout) {
  const out = String(stdout || '');
  const what = label || 'script';
  if (/MISSING/.test(out)) {
    const m = out.match(/MISSING\s+(\S+)/);
    return { ok: false, spawned: false, error: 'Script absent sous Windows : ' + (m ? m[1] : '?') };
  }
  const lm = out.match(/LAUNCHED(?:_FALLBACK)?\s+(\S+)/);
  if (lm) {
    return { ok: true, spawned: true, pid: /^\d+$/.test(lm[1]) ? Number(lm[1]) : null,
      result: 'Lancement de ' + what + ' demande sous Windows (detache, survit a la session SSH)' };
  }
  if (/CREATE_FAILED|CREATE_ERROR|FAILED/.test(out)) {
    return { ok: false, spawned: false, error: 'Lancement Windows refuse : ' + out.slice(0, 200) };
  }
  return { ok: false, spawned: false, error: 'Lancement Windows non confirme : ' + out.slice(0, 200) };
}

// Commande POSIX de démarrage Basalt (Pop OS). setsid + nohup : le serveur survit
// à la fermeture du shell SSH ; `bash -lc` recharge le PATH de l'utilisateur (CUDA).
function linuxBasaltStartCmd() {
  return "cd $HOME && setsid nohup bash -lc '" + LINUX_BASALT_START + "' >> " +
    LINUX_BASALT_LOG + ' 2>&1 < /dev/null & echo STARTED';
}

// Commande POSIX d'arrêt Basalt (Pop OS).
// `~/script/stop-basalt.sh` quand elle existe (écrite par Gabriel) ; sinon repli.
// ⛔ Le repli n'utilise AUCUN motif qui traverse la ligne de commande du shell
// exécutant le script : `pkill -f 'basalt.*serve'` matcherait cette ligne (le
// script cite « stop-basalt.sh » puis « serve/… ») et tuerait le shell avant
// d'avoir tué le moteur. On cible donc des tokens qui n'apparaissent que dans la
// ligne de commande du moteur : son nom exact (`pkill -x basalt`), son fichier
// de config (`basa[l]t_config`) et son binaire (`bin/basa[l]t`). Les classes [x]
// gardent une regex équivalente sans que le texte du motif se matche lui-même.
function linuxBasaltStopCmd() {
  return 'if [ -x ' + LINUX_BASALT_STOP + ' ]; then setsid ' + LINUX_BASALT_STOP +
    ' >> /tmp/basalt-stop.log 2>&1 < /dev/null & echo STOP_SCRIPT; ' +
    'else pkill -x basalt 2>/dev/null; pkill -f \'basa[l]t_config\' 2>/dev/null; ' +
    'pkill -f \'bin/basa[l]t\' 2>/dev/null; echo STOP_FALLBACK; fi';
}

function windowsStartScript(engine) {
  // ⛔ Plus AUCUN repli : jusqu'au 10/12/2026 un moteur inconnu lançait Strata en
  // silence (même cerveau que Basalt mais 2× plus lent). On refuse, on ne devine pas.
  const path = WIN_START_SCRIPTS[engine];
  if (!path) {
    return '$ErrorActionPreference = "SilentlyContinue"; Write-Output ("UNKNOWN_ENGINE " + ' +
      psSingle(String(engine || '')) + '); exit 1';
  }
  return [
    '$p = ' + psSingle(path),
    'if (-not (Test-Path $p)) { Write-Output ("MISSING " + $p); exit 2 }',
    'if ($p -like "*.ps1") { Start-Process -FilePath "powershell.exe" -ArgumentList "-NoProfile","-ExecutionPolicy","Bypass","-File",$p -WindowStyle Hidden } else { Start-Process -FilePath $p -WindowStyle Hidden }',
    'Write-Output ("LAUNCHED " + $p)',
  ].join('; ');
}

function windowsStartResult(engine, stdout) {
  const out = String(stdout || '');
  const key = WIN_START_SCRIPTS[engine] ? engine : null;
  if (!key || /UNKNOWN_ENGINE/.test(out)) {
    return { ok: false, error: 'Moteur inconnu sous Windows : ' + String(engine || '?') +
      ' — aucun lanceur associe (connus : ' + Object.keys(WIN_START_SCRIPTS).join(', ') + ')' };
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

// ─── Sondes de processus (lecture seule) : moteur + config Basalt ───────────
// Windows : liste les moteurs connus avec leur ligne de commande (une par ligne),
// puis, pour basalt.exe, le contenu du JSON passé à --config (préfixe BASALTCFG).
// Basalt ne met NI le pack NI le kv dans sa cmdline : sans ce JSON la carte ne
// pourrait afficher que « moteur Basalt ».
//
// `Where-Object Name -match` filtre sur le NOM, donc les chemins de config
// (« basalt-run ») ne créent pas de bruit. Deux précautions apprises sur .224 :
//  - PowerShell passe en `-EncodedCommand` (UTF-16LE base64) : aucun guillemet à
//    imbriquer dans ssh/cmd, plus de casse possible ;
//  - Win32_Process.CommandLine peut être VIDE (process élevé, ou pendant un long
//    chargement) : pour strata.exe, on relit alors son fichier de lancement
//    strata-<pack>.json (le .log le plus récent) et on reconstruit la même ligne
//    de commande. Lecture seule, aucun lancement.
function windowsProcScript() {
  return [
    "$ProgressPreference='SilentlyContinue'",
    "$procs = Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'basalt|strata|llama|ninfer' }",
    "foreach ($p in $procs) { $p.ProcessId.ToString() + ' ' + $p.Name + ' ' + $p.CommandLine }",
    "$srv = $procs | Where-Object { $_.Name -eq 'strata.exe' } | Select-Object -First 1",
    "if ($srv -and -not $srv.CommandLine) {",
    "  $cand = Get-ChildItem 'C:\\llm\\strata\\strata-*.json' -ErrorAction SilentlyContinue |",
    "    ForEach-Object { $log = [IO.Path]::ChangeExtension($_.FullName, '.log'); if (Test-Path $log) { [pscustomobject]@{ J = $_.FullName; T = (Get-Item $log).LastWriteTime } } } |",
    "    Sort-Object T -Descending | Select-Object -First 1",
    "  if ($cand) {",
    "    $j = Get-Content $cand.J -Raw | ConvertFrom-Json",
    "    $a = @()",
    "    foreach ($x in $j.args) { if ($x -match '\\s') { $a += ('\\\"' + $x + '\\\"') } else { $a += $x } }",
    "    ([string]$j.exe) + ' --serve ' + ($a -join ' ') + ' --port ' + [string]$j.port",
    "  }",
    "}",
    // Basalt : le pack, le kv, le contexte et les slots vivent dans --config.
    // Selon la version, le --config reste sur basalt.exe (lanceur supervisé) ou
    // n'existe plus que sur basalt.exe enfant (le serveur python ne reçoit que
    // --model/--engine-bin). Repli : on retrouve la config du lancement dans le
    // dossier de Gabriel, EXIGEANT qu'elle cite le pack réellement servi — on ne
    // devine jamais un pack depuis un fichier de config trouvé au hasard.
    "$b = @($procs | Where-Object { $_.Name -match '^basalt.*\\.exe$' -and $_.CommandLine })",
    "$pack = $null",
    "foreach ($bp in $b) { if (-not $pack -and $bp.CommandLine -match '--model\\s+\"?([^\"\\s]+\\.basalt)') { $pack = $Matches[1] } }",
    "$cfgEmitted = $false",
    "foreach ($bp in $b) {",
    "  if (-not $cfgEmitted -and $bp.CommandLine -match '--config\\s+\"?([^\"\\s]+\\.json)') {",
    "    $cf = $Matches[1]",
    "    if (Test-Path -LiteralPath $cf) { [Console]::Out.WriteLine('BASALTCFG ' + ((Get-Content -LiteralPath $cf -Raw) -replace '\\s+', ' ')); $cfgEmitted = $true }",
    "  }",
    "}",
    "if ($b.Count -gt 0 -and -not $cfgEmitted) {",
    "  $pk = if ($pack) { [IO.Path]::GetFileName($pack) } else { '' }",
    "  $cfgs = @(Get-ChildItem 'C:\\llm\\basalt-run\\basalt_config*.json' -ErrorAction SilentlyContinue)",
    "  $pick = $null",
    "  if ($pk) { $pick = $cfgs | Where-Object { (Get-Content -LiteralPath $_.FullName -Raw) -like ('*' + $pk + '*') } | Select-Object -First 1 }",
    "  if (-not $pick -and $cfgs.Count -eq 1) { $pick = $cfgs[0] }",
    "  if ($pick) { [Console]::Out.WriteLine('BASALTCFG ' + ((Get-Content -LiteralPath $pick.FullName -Raw) -replace '\\s+', ' ')) }",
    "}",
  ].join('\n');
}

// Pop OS : même principe en POSIX. `--config` est lu sur la ligne du processus
// Basalt (launcher python serve/server.py --engine-bin …/basalt.exe --config …),
// puis le JSON est renvoyé sur une ligne BASALTCFG. Classes [x] : les motifs ne
// se matchent pas eux-mêmes dans la ligne de commande du shell qui les exécute.
function linuxProcScript() {
  return "ps -eo args --no-headers 2>/dev/null | grep -Ei 'ninf[e]r|llama-serve[r]|serve/serve[r].py|strat[a]|basa[l]t' | grep -v grep | head -3; " +
    "cfg=$(ps -eo args --no-headers 2>/dev/null | grep -E '[b]asalt.*--config' | head -1 | sed -n 's/.*--config[= ]\\+\\([^ ]*\\.json\\).*/\\1/p'); " +
    'if [ -n "$cfg" ] && [ -r "$cfg" ]; then echo "BASALTCFG $(tr -d \'\\n\' < "$cfg")"; fi';
}

module.exports = {
  GABRIEL_HOST, SSH_OPTS, SSH_OPTS_STR, GABRIEL_TARGETS, OS_MARKER,
  sshTarget, sshArgs, parseGabrielProbe,
  WIN_START_SCRIPTS, windowsKillScript, windowsKillResult,
  windowsStartScript, windowsStartResult, windowsWaitScript, windowsWaitResult,
  windowsShutdownScript, windowsShutdownResult, psSingle,
  BASALT_WIN_DIR, WIN_BASALT_START, WIN_BASALT_STOP, WIN_QWEN4_START, LINUX_BASALT_START, LINUX_BASALT_STOP,
  LINUX_BASALT_LOG, windowsDetachedScript, windowsDetachedResult,
  linuxBasaltStartCmd, linuxBasaltStopCmd, windowsProcScript, linuxProcScript,
};
