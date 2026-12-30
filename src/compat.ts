import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import * as fs from 'node:fs/promises';
import {childEnv, run} from './runner.ts';
import {findAgy, findCodex, loadConfig, type Config} from './config.ts';
import {clearGlobalStaleLock, stateDir} from './state.ts';
import {bridgeConfig, bridgeEntry, resolvedNodeExe} from '../launcher.mjs';

import {updateCompatRecord, meetsMinNode, parseVersion, readCompat, verifyAgyCompat, verifyCodexCompat,
  dismissVersionChanges, type DepCompat, type CompatStore} from './core/src/compat.ts';
export * from './core/src/compat.ts';

export interface LockReport {
  status: 'free' | 'live' | 'stale' | 'legacy';
  pid?: number;
  startedAt?: string;
  runId?: string;
}

export interface DoctorReport {
  checkedAt: string;
  node: {exe: string; version: string; ok: boolean; required: string};
  config: {ok: boolean; path: string; adapter: string; reason?: string};
  codex: {found: boolean; compat?: DepCompat; reason?: string};
  agy: {found: boolean; compat?: DepCompat; reason?: string};
  git: {found: boolean; optional: true; exe?: string; version?: string; note: string};
  plugin: {status: 'installed' | 'outdated' | 'absent'; dir: string; command?: string; reason?: string; timeoutSeconds?: number};
  codexMcp: {registered: boolean; status: string; command?: string; reason?: string};
  lock: LockReport;
  compat: CompatStore;
}

export async function inspectLock(state = stateDir()): Promise<LockReport> {
  const lock = path.join(state, 'active.lock');
  try {
    const meta = await fs.lstat(lock);
    if (!meta.isFile() || meta.isSymbolicLink()) return {status: 'legacy'};
    const data = JSON.parse(await fs.readFile(lock, 'utf8'));
    if (!Number.isSafeInteger(data.pid) || data.pid <= 0) return {status: 'legacy'};
    try {
      process.kill(data.pid, 0);
      return {status: 'live', pid: data.pid, startedAt: data.startedAt, runId: data.runId};
    } catch (error) {
      if (error.code === 'ESRCH') return {status: 'stale', pid: data.pid, startedAt: data.startedAt, runId: data.runId};
      return {status: 'live', pid: data.pid, startedAt: data.startedAt, runId: data.runId};
    }
  } catch (error) {
    if (error.code === 'ENOENT') return {status: 'free'};
    return {status: 'legacy'};
  }
}

export async function clearStaleLock(state = stateDir()): Promise<{cleared: boolean; status: LockReport['status']}> {
  return clearGlobalStaleLock(state);
}

export async function findGit(invoke = run) {
  const note = 'Optional enhancement for Git repo resume delta & workspace write change summary; not required for delegation.';
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(item => path.isAbsolute(item))) {
    const candidate = path.join(dir, process.platform === 'win32' ? 'git.exe' : 'git');
    if ((await fs.stat(candidate).catch(() => undefined))?.isFile()) {
      const res = await invoke(candidate, ['--version'], '', os.tmpdir(), childEnv('doctor'), 5000).catch(() => undefined);
      return {found: true, optional: true as const, exe: candidate, version: res?.exitCode === 0 ? parseVersion(res.stdout) : '', note};
    }
  }
  return {found: false, optional: true as const, note};
}

export async function inspectRegisteredNode(
  command: unknown,
  invoke = run
): Promise<{ok: boolean; command?: string; resolved?: string; reason?: string}> {
  if (typeof command !== 'string' || !command.trim()) return {ok: false, reason: 'missing_node_command'};
  if (!path.isAbsolute(command)) return {ok: false, command, reason: 'unstable_node_path'};
  let real: string;
  try {
    real = await fs.realpath(command);
    if (!(await fs.stat(real)).isFile()) return {ok: false, command, reason: 'node_missing'};
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return {ok: false, command, reason: 'node_missing'};
    return {ok: false, command, reason: 'node_unreadable'};
  }
  if (path.relative(command, real) !== '') {
    return {ok: false, command, resolved: real, reason: 'node_symlink'};
  }
  const currentReal = resolvedNodeExe();
  if (path.relative(real, currentReal) === '') {
    return meetsMinNode() ? {ok: true, command, resolved: real} : {ok: false, command, resolved: real, reason: 'node_too_old'};
  }
  const probe = await invoke(real, ['--version'], '', os.tmpdir(), childEnv('doctor'), 5000).catch(() => undefined);
  const version = probe && !probe.reason && probe.exitCode === 0 ? parseVersion(probe.stdout + '\n' + probe.stderr) : '';
  if (!version || !meetsMinNode(version)) return {ok: false, command, resolved: real, reason: 'node_too_old'};
  return {ok: true, command, resolved: real};
}

export async function inspectPluginStatus(
  repoRoot: string,
  home = os.homedir(),
  invoke = run
): Promise<{status: 'installed' | 'outdated' | 'absent'; dir: string; command?: string; reason?: string; timeoutSeconds?: number}> {
  const dir = path.join(home, '.gemini', 'config', 'plugins', 'agydex');
  const manifest = await fs.readFile(path.join(dir, 'plugin.json'), 'utf8').catch(() => null);
  const mcpRaw = await fs.readFile(path.join(dir, 'mcp_config.json'), 'utf8').catch(() => null);
  const agent = await fs.readFile(path.join(dir, 'agents', 'sub-codex.md'), 'utf8').catch(() => null);
  const legacyAgent = await fs.readFile(path.join(dir, 'agents', 'codex-reviewer.md'), 'utf8').catch(() => null);
  if (!manifest && !mcpRaw && !agent && !legacyAgent) return {status: 'absent', dir};
  if (!manifest || !mcpRaw || !agent || legacyAgent !== null) return {status: 'outdated', dir};
  try {
    const parsed = JSON.parse(mcpRaw);
    const server = parsed?.mcpServers?.codex;
    const command = typeof server?.command === 'string' ? server.command : undefined;
    const timeoutSeconds = typeof server?.timeoutSeconds === 'number' && Number.isInteger(server.timeoutSeconds) ? server.timeoutSeconds : undefined;
    const args: string[] = Array.isArray(server?.args) ? server.args : [];
    const expectedEntry = bridgeEntry(repoRoot);
    const sourceAgent = await fs.readFile(path.join(repoRoot, '.agents', 'agents', 'sub-codex.md'), 'utf8');
    const entryMatch = args.some(arg => typeof arg === 'string' && path.isAbsolute(arg) && !path.relative(arg, expectedEntry));
    if (!entryMatch || agent !== sourceAgent) {
      return {status: 'outdated', dir, ...(command ? {command} : {}), ...(timeoutSeconds !== undefined ? {timeoutSeconds} : {})};
    }
    const nodeCheck = await inspectRegisteredNode(command, invoke);
    if (!nodeCheck.ok) {
      return {status: 'outdated', dir, ...(command ? {command} : {}), ...(timeoutSeconds !== undefined ? {timeoutSeconds} : {}), ...(nodeCheck.reason ? {reason: nodeCheck.reason} : {})};
    }
    return {status: 'installed', dir, ...(command ? {command} : {}), ...(timeoutSeconds !== undefined ? {timeoutSeconds} : {})};
  } catch {
    return {status: 'outdated', dir};
  }
}

export async function runDoctor(options: {
  repoRoot?: string;
  state?: string;
  configPath?: URL;
  home?: string;
  invoke?: typeof run;
  acknowledgeVersionChanges?: boolean;
} = {}): Promise<DoctorReport> {
  const repoRoot = options.repoRoot ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const state = options.state ?? stateDir();
  const invoke = options.invoke ?? run;
  const configUrl = options.configPath ?? bridgeConfig(repoRoot);
  let config: Config = {};
  let configOk = true;
  let configReason: string | undefined;
  try {
    config = await loadConfig(configUrl);
  } catch (error) {
    configOk = false;
    configReason = error.message;
  }

  const [codexResult, agy, git] = await Promise.all([
    (async (): Promise<{report: DoctorReport['codex']; exe?: string}> => {
      try {
        const exe = await findCodex(config);
        const compat = await verifyCodexCompat(exe, os.tmpdir(), Date.now() + 20000, state, undefined, invoke, true, options.acknowledgeVersionChanges);
        return {report: {found: true, compat, ...(compat.reason ? {reason: compat.reason} : {})}, exe};
      } catch (error) {
        return {report: {found: false, reason: error.message}};
      }
    })(),
    (async (): Promise<DoctorReport['agy']> => {
      try {
        const agyExe = await findAgy(config);
        const compat = await verifyAgyCompat(agyExe, path.dirname(agyExe), Date.now() + 15000, state, undefined, invoke, true, options.acknowledgeVersionChanges, true);
        return {found: true, compat, ...(compat.reason ? {reason: compat.reason} : {})};
      } catch (error) {
        return {found: false, reason: error.message};
      }
    })(),
    findGit(invoke)
  ]);
  const codex = codexResult.report;
  const codexExe = codexResult.exe;
  if (git.found && git.exe) {
    await updateCompatRecord(state, () => ({git: {exe: git.exe, version: git.version || 'unknown', checkedAt: new Date().toISOString()}})).catch(() => {});
  }

  let codexMcp: DoctorReport['codexMcp'] = {registered: false, status: 'codex_unavailable'};
  if (codexExe) {
    const res = await invoke(codexExe, ['mcp', 'get', 'agydex', '--json'], '', os.tmpdir(), childEnv('doctor'), 8000).catch(() => undefined);
    if (res && res.exitCode === 0) {
      try {
        const reg = JSON.parse(res.stdout);
        const args: string[] = Array.isArray(reg?.transport?.args) ? reg.transport.args : [];
        const command = typeof reg?.transport?.command === 'string' ? reg.transport.command : undefined;
        const expectedEntry = bridgeEntry(repoRoot);
        const entryOk = args.includes('--client=codex') &&
          args.some(arg => typeof arg === 'string' && path.isAbsolute(arg) && !path.relative(arg, expectedEntry));
        const nodeCheck = entryOk ? await inspectRegisteredNode(command, invoke) : undefined;
        const ok = entryOk && !!nodeCheck?.ok;
        codexMcp = {
          registered: true,
          status: ok ? 'configured' : 'outdated',
          ...(command ? {command} : {}),
          ...(nodeCheck && !nodeCheck.ok && nodeCheck.reason ? {reason: nodeCheck.reason} : {})
        };
      } catch {
        codexMcp = {registered: true, status: 'unreadable'};
      }
    } else {
      codexMcp = {registered: false, status: 'not_registered'};
    }
  }

  const plugin = await inspectPluginStatus(repoRoot, options.home, invoke);
  const lock = await inspectLock(state);
  if (options.acknowledgeVersionChanges) await dismissVersionChanges(state);
  const compat = await readCompat(state);

  return {
    checkedAt: new Date().toISOString(),
    node: {exe: resolvedNodeExe(), version: process.versions.node, ok: meetsMinNode(), required: '>=22.14.0'},
    config: {ok: configOk, path: configUrl.protocol === 'file:' ? fileURLToPath(configUrl) : String(configUrl), adapter: config.adapter ?? 'auto', ...(configReason ? {reason: configReason} : {})},
    codex,
    agy,
    git,
    plugin,
    codexMcp,
    lock,
    compat
  };
}
