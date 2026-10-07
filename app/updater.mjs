// Replaces the running packaged app with a verified release archive, then relaunches it.
// A running app cannot overwrite its own files (Windows locks them, and macOS would mix
// two versions inside one bundle), so a detached script swaps the folders after Sheet exits.
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';

const run = promisify(execFile);

const MAC_SCRIPT = `#!/bin/sh
# Arguments: pid target replacement backup staging work log launch
pid="$1"; target="$2"; replacement="$3"; backup="$4"; staging="$5"; work="$6"; log="$7"; launch="$8"
note() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $1" >> "$log"; }
i=0
while kill -0 "$pid" 2>/dev/null; do
  i=$((i + 1))
  if [ "$i" -gt 600 ]; then note "Sheet did not quit; the update was not installed"; rm -rf "$staging" "$work"; exit 1; fi
  sleep 0.2
done
if mv "$target" "$backup"; then
  if mv "$replacement" "$target"; then note "installed $target"
  else note "could not move the new version into place; restoring"; mv "$backup" "$target"
  fi
else note "could not move the current version aside"
fi
# Never delete the staging folder (which holds the backup) while the app is missing.
[ -d "$target" ] && rm -rf "$staging"
rm -rf "$work"
[ "$launch" = launch ] && open "$target"
exit 0
`;

const WINDOWS_SCRIPT = `$ProcessId = [int]$env:SHEET_UPDATE_PID; $Target = $env:SHEET_UPDATE_TARGET; $Replacement = $env:SHEET_UPDATE_REPLACEMENT
$Backup = $env:SHEET_UPDATE_BACKUP; $Staging = $env:SHEET_UPDATE_STAGING; $Work = $env:SHEET_UPDATE_WORK; $Log = $env:SHEET_UPDATE_LOG; $Launch = $env:SHEET_UPDATE_LAUNCH
function Note($message) { Add-Content -LiteralPath $Log -Value "$((Get-Date).ToUniversalTime().ToString('o')) $message" -ErrorAction SilentlyContinue }
Note "waiting for Sheet ($ProcessId) to quit"
$deadline = (Get-Date).AddSeconds(120)
while (Get-Process -Id $ProcessId -ErrorAction SilentlyContinue) {
  if ((Get-Date) -gt $deadline) {
    Note 'Sheet did not quit; the update was not installed'
    Remove-Item -LiteralPath $Staging -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $Work -Recurse -Force -ErrorAction SilentlyContinue
    exit 1
  }
  Start-Sleep -Milliseconds 200
}
Note 'Sheet has quit; replacing the app'
# Helper processes and antivirus scans can hold files briefly after Sheet exits.
$moved = $false; $problem = $null
for ($i = 0; $i -lt 75 -and -not $moved; $i++) {
  try { [System.IO.Directory]::Move($Target, $Backup); $moved = $true }
  catch { $problem = $_; Start-Sleep -Milliseconds 200 }
}
if ($moved) {
  try { [System.IO.Directory]::Move($Replacement, $Target); Note "installed $Target" }
  catch { Note "could not move the new version into place; restoring: $_"; try { [System.IO.Directory]::Move($Backup, $Target) } catch { Note "could not restore the previous version: $_" } }
} else { Note "Sheet files stayed in use; the update was not installed: $problem" }
if (Test-Path -LiteralPath $Target) { Remove-Item -LiteralPath $Staging -Recurse -Force -ErrorAction SilentlyContinue }
Remove-Item -LiteralPath $Work -Recurse -Force -ErrorAction SilentlyContinue
if ($Launch -eq 'launch') { Start-Process -FilePath (Join-Path $Target 'Sheet.exe') }
`;

const exists = file => fs.access(file).then(() => true, () => false);

// The folder that holds this copy of Sheet: Sheet.app on macOS, the extracted folder on Windows.
export function installLocation(platform, executable) {
  if (platform === 'darwin') {
    const bundle = path.posix.resolve(executable, '../../..');
    if (path.posix.extname(bundle) !== '.app') throw Error('Sheet must run from Sheet.app to install updates.');
    if (bundle.includes('/AppTranslocation/')) throw Error('Move Sheet.app to your Applications folder, open it from there, then install the update again.');
    return bundle;
  }
  if (platform === 'win32') return path.win32.dirname(executable);
  throw Error('Updates install on macOS and Windows.');
}

async function extract(platform, archive, destination) {
  await fs.mkdir(destination, { recursive: true });
  if (platform === 'darwin') {
    await run('ditto', ['-x', '-k', archive, destination], { maxBuffer: 1 << 20 });
  } else {
    await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory($env:SHEET_UPDATE_ARCHIVE, $env:SHEET_UPDATE_DESTINATION)'],
    { env: { ...process.env, SHEET_UPDATE_ARCHIVE: archive, SHEET_UPDATE_DESTINATION: destination }, windowsHide: true, maxBuffer: 1 << 20 });
  }
}

async function findApp(platform, folder) {
  if (platform === 'darwin') {
    const bundle = path.join(folder, 'Sheet.app');
    return await exists(path.join(bundle, 'Contents/MacOS/Sheet')) ? bundle : null;
  }
  if (await exists(path.join(folder, 'Sheet.exe'))) return folder;
  for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
    if (entry.isDirectory() && await exists(path.join(folder, entry.name, 'Sheet.exe'))) return path.join(folder, entry.name);
  }
  return null;
}

// Unpack and check the archive next to the installed app, so the final swap is a rename.
export async function prepareUpdate({ archive, version, workDir, platform = process.platform, arch = process.arch, executable }) {
  const target = installLocation(platform, executable);
  const parent = path.dirname(target);
  try { await fs.access(parent, fs.constants.W_OK); await fs.access(target, fs.constants.W_OK); }
  catch { throw Error(`Sheet cannot replace itself in ${parent}. Move Sheet to a folder you can write to, such as Applications, then try again.`); }
  const staging = path.join(parent, `.sheet-update-${randomUUID()}`);
  try {
    const unpacked = path.join(staging, 'new');
    try { await extract(platform, archive, unpacked); }
    catch { throw Error('The update archive could not be unpacked. Try again.'); }
    const replacement = await findApp(platform, unpacked);
    if (!replacement) throw Error('The update archive does not contain the Sheet app.');
    const info = JSON.parse(await fs.readFile(path.join(replacement, platform === 'darwin' ? 'Contents/Resources/app' : 'resources/app', 'BUILD-INFO.json'), 'utf8').catch(() => 'null'));
    if (!info?.standalone || info.version !== version || info.platform !== platform || info.arch !== arch) {
      throw Error(`The update archive is not Sheet ${version} for this ${platform === 'darwin' ? 'Mac' : 'PC'}.`);
    }
    if (platform === 'darwin') await run('xattr', ['-dr', 'com.apple.quarantine', replacement]).catch(() => {});
    const script = path.join(workDir, platform === 'darwin' ? 'install-update.sh' : 'install-update.ps1');
    await fs.writeFile(script, platform === 'darwin' ? MAC_SCRIPT : WINDOWS_SCRIPT, { mode: 0o700 });
    return { platform, target, replacement, backup: path.join(staging, 'previous'), staging, workDir, script };
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

// Start the swap. It waits for `pid` to exit, so quit once this resolves.
export function launchUpdate(plan, { pid, log, relaunch = true, spawnImpl = spawn }) {
  const args = [String(pid), plan.target, plan.replacement, plan.backup, plan.staging, plan.workDir, log, relaunch ? 'launch' : 'skip'];
  const started = (child, event) => new Promise((resolve, reject) => {
    child.once('error', () => reject(Error('The update could not be started. Try again.')));
    child.once(event, code => event === 'exit' && code !== 0 ? reject(Error('The update could not be started. Try again.')) : resolve());
    child.unref();
  });
  if (plan.platform === 'darwin') {
    return started(spawnImpl('/bin/sh', [plan.script, ...args], { detached: true, stdio: 'ignore' }), 'spawn');
  }
  // PowerShell exits before running anything when started with DETACHED_PROCESS (no console),
  // and a non-detached child dies with Sheet's job object. A child's own children leave that
  // job, so this short-lived PowerShell starts the swap script as a hidden, independent process.
  // Paths travel in the environment because Start-Process does not quote its arguments.
  const names = ['PID', 'TARGET', 'REPLACEMENT', 'BACKUP', 'STAGING', 'WORK', 'LOG', 'LAUNCH'];
  const env = { ...process.env, SHEET_UPDATE_SCRIPT: plan.script, ...Object.fromEntries(names.map((name, i) => [`SHEET_UPDATE_${name}`, args[i]])) };
  const command = "Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -WindowStyle Hidden -ArgumentList @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ('\"' + $env:SHEET_UPDATE_SCRIPT + '\"')) -ErrorAction Stop";
  return started(spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command],
    { env, stdio: 'ignore', windowsHide: true }), 'exit');
}
