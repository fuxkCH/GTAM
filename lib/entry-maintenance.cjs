const fs = require('node:fs');
const path = require('node:path');
const {execFile} = require('node:child_process');

// Coalesce writes from a single Shell save. Poll only as a fallback for missed
// directory events, including Store volumes that reject directory watchers.
const settleMs = 1000;
const recheckMs = 5 * 60 * 1000;
const repairTimeoutMs = 60000; // Same bound as the installer status probe.

function maintainEntry({entryDirectory, dataRoot, configFile, log}) {
  const script = path.resolve(__dirname, '../scripts/repair-entry.ps1');
  const shell = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
    '-EntryDirectory', entryDirectory, '-DataRoot', dataRoot, '-ConfigFile', configFile];
  const watchers = [];
  let timer, worker, pending = false, closed = false, lastStatus;

  function schedule() {
    if (closed) return;
    clearTimeout(timer);
    timer = setTimeout(check, settleMs);
  }
  function watch(directory, recursive, matches) {
    try {
      const watcher = fs.watch(directory, {recursive}, (_, name) => {
        if (!name || matches.test(name)) schedule();
      });
      watcher.on('error', () => { watcher.close(); schedule(); });
      watchers.push(watcher);
    } catch { /* The periodic check retries missing or inaccessible directories. */ }
  }
  function check() {
    if (closed) return;
    if (worker) { pending = true; return; }
    worker = execFile(shell, args, {windowsHide:true, timeout:repairTimeoutMs}, (error, stdout, stderr) => {
      worker = null;
      if (closed) return;
      try {
        if (error) throw Error(stderr.trim().split(/\r?\n/u)[0] || error.code || 'native_entry_check_failed');
        const status = JSON.parse(stdout);
        if (!Array.isArray(status.roots) || !status.programs || !status.desktop) throw Error('native_entry_check_invalid');
        for (const watcher of watchers.splice(0)) watcher.close();
        for (const directory of status.roots) {
          watch(directory, directory === status.programs, /\.lnk$/iu);
        }
        watch(path.dirname(status.desktop), false, /^(ChatGPT\.exe|resources)$/iu);
        watch(entryDirectory, false, /^(Start-GTAM|native-control)\.ps1$/iu);
        if (stdout !== lastStatus) log({event:'entry_checked', desktop:status.desktop, state:status.state});
        lastStatus = stdout;
      } catch (failure) {
        if (lastStatus !== failure.message) log({event:'entry_repair_deferred', reason:failure.message});
        lastStatus = failure.message;
      }
      if (pending) { pending = false; schedule(); }
    });
  }
  const interval = setInterval(check, recheckMs);
  check();
  return () => {
    closed = true;
    clearInterval(interval);
    clearTimeout(timer);
    for (const watcher of watchers) watcher.close();
    worker?.kill();
  };
}
module.exports = {maintainEntry};
