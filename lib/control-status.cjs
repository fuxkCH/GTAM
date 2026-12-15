const fs = require('node:fs');
const path = require('node:path');
const {setTimeout: delay} = require('node:timers/promises');
const {inspectOwner, findStandaloneControlOwner, sameControlOwner} = require('./control-owner.cjs');
const {connectControl} = require('./control-client.cjs');
const {sameOwner} = require('./task-state.cjs');
const {AppClient} = require('./app-client.cjs');

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/u, '')); }
  catch { return null; }
}

// Desktop can replace its first app-server while the installer is checking it.
// Repeat the entire read-only probe on the same Desktop at the startup poll interval.
async function verifyCurrentDesktop(verify, settings, ownerWaitMs) {
  const pollMs = 250;
  const deadline = performance.now() + ownerWaitMs;
  for (;;) {
    try { return await verify(settings); }
    catch (error) {
      if (!['control_owner_unavailable', 'desktop_entry_owner_changed', 'control_connection_closed',
        'control_closed_before_initialize', 'control_not_connected', 'desktop_process_timeout'].includes(error.message)) throw error;
      if (performance.now() + pollMs >= deadline) throw error;
      await delay(pollMs);
    }
  }
}

async function controlStatus({dataRoot, home, installedRoot, version, entryDirectory, timeoutMs = 5000, ownerWaitMs = 0}, {
  read = readJson, inspect = inspectOwner, find = findStandaloneControlOwner,
  connect = connectControl, app = (thread, options) => new AppClient(thread, options), verify = settings => require('../scripts/verify-control-desktop.cjs').verifyDesktop(settings)
} = {}) {
  const report = {
    native: {state: 'unavailable'}, agent: {state: 'unverified'},
    handoff: {state: 'pending_chat'}, appTools: {state: 'pending_chat'}, hooks: {state: 'unknown'}
  };
  const installation = entryDirectory && read(path.join(entryDirectory, 'installation.json'));
  // Recheck the receipt against live processes and RPC. A saved success alone never establishes connectivity.
  const receipt = installation && read(path.join(installation.launcherDirectory, 'last-start.json'));
  let desktopOwner;
  if (receipt?.desktop) {
    try {
      const settings = {desktop: receipt.desktop, launcherPath: receipt.launcher, nativePath: installation.environment.nativePath, home, timeoutMs};
      desktopOwner = (await verifyCurrentDesktop(verify, settings, ownerWaitMs)).owner;
      report.native = {state: 'connected'};
    } catch (error) { report.native.reason = error.message; }
  } else if (installation?.state === 'pending_restart') {
    report.native = {state: 'pending_restart'};
  }
  const agent = read(path.join(dataRoot, 'standalone.json'));
  if (!agent?.running) { report.agent = {state: 'stopped'}; return report; }
  let client;
  try {
    if (agent.version !== version || path.resolve(agent.sourceRoot || '.').toLowerCase() !== path.resolve(installedRoot).toLowerCase()) throw Error('agent_installation_mismatch');
    const actual = await inspect(agent.agentPid, undefined, timeoutMs);
    if (!sameOwner(agent.agentOwner, actual.chain?.[0])) throw Error('agent_identity_changed');
    const child = await inspect(agent.monitorPid, undefined, timeoutMs);
    if (!sameOwner(agent.monitorOwner, child.chain?.[0]) || !sameOwner(agent.agentOwner, child.chain?.[1])) throw Error('monitor_identity_changed');
    report.agent = {state: 'running'};
    const runtimeFile = path.join(dataRoot, 'standalone-runtime.json');
    const runtime = read(runtimeFile);
    if (!runtime?.controlHandoff) return report;
    report.handoff = {state: 'unverified'};
    const settings = {runtimeFile, pipe: runtime.CODEX_APP_TOOLS_PIPE_PATH, pid: agent.monitorPid, home, timeoutMs};
    const owner = await find(settings);
    if (desktopOwner && !sameControlOwner(desktopOwner, owner)) throw Error('control_handoff_owner_mismatch');
    client = await connect({...owner, timeoutMs});
    const loaded = await client.request('thread/loaded/list', {});
    if (!Array.isArray(loaded?.data)) throw Error('control_loaded_list_invalid');
    report.native = {state: 'connected'};
    report.handoff = {state: 'connected'};
    try {
      const result = await client.request('hooks/list', {cwds: [installedRoot]});
      const hooks = result.data?.flatMap(item => item.hooks || []).filter(hook => hook.pluginId === 'GTAM@gtam-local' || hook.key?.startsWith('GTAM@gtam-local:')) || [];
      report.hooks = {state: hooks.length ? hooks.every(hook => hook.enabled && hook.trustStatus === 'trusted') ? 'trusted' : 'review_required' : 'unavailable'};
    } catch (error) { report.hooks = {state: 'unknown', reason: error.message}; }
    // Desktop may start the plugin before assigning a caller. Only probe metadata on this verified service.
    const threadId = runtime.CODEX_THREAD_ID || loaded.data.find(id => typeof id === 'string' && id.length > 0);
    if (threadId && runtime.CODEX_APP_TOOLS_PIPE_PATH) {
      try {
        await app(threadId, {pipe: runtime.CODEX_APP_TOOLS_PIPE_PATH, callerHostId: runtime.CODEX_APP_TOOLS_CALLER_HOST_ID, timeoutMs}).call('read_thread', {threadId, includeTurns: false});
        report.appTools = {state: 'connected'};
      } catch (error) { report.appTools = {state: 'unavailable', reason: error.message}; }
    }
    if (!sameControlOwner(owner, await find(settings))) throw Error('control_handoff_owner_mismatch');
  } catch (error) {
    if (report.handoff.state !== 'pending_chat') {
      if (!desktopOwner) report.native = {state: 'unavailable', reason: error.message};
      report.hooks = {state: 'unknown'};
      report.handoff = {state: 'unverified', reason: error.message};
      report.appTools = {state: 'unverified'};
    } else { report.agent = {state: 'unverified', reason: error.message}; }
  } finally { if (client) await client.close().catch(() => {}); }
  return report;
}
module.exports = {controlStatus};
