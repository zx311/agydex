import {acpOptions, appOptions, execOptions, hasFlag, supportsExec, supportsNoServer} from './cli-capabilities.ts';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import * as fs from 'node:fs/promises';
import {childEnv, run} from './runner.ts';
import {stateDir} from "./state.ts";

export {CODEX_REQUIRED_FLAGS} from './cli-capabilities.ts';
export const AGY_REQUIRED_FLAGS = [
  '--add-dir', '--agent', '--mode', '--sandbox', '--settings',
  '--input-format', '--output-format', '--json-schema', '--conversation', '--print-timeout'
];

export interface VersionChange {
  from: string;
  to: string;
  detectedAt: string;
}

export interface DepCompat {
  exe: string;
  mtimeMs: number;
  version: string;
  checkedAt: string;
  status: 'verified' | 'failed';
  reason?: string;
  capabilities: Record<string, boolean>;
  advisories?: string[];
  versionChanged?: VersionChange;
}

export interface CompatStore {
  nodeVersion: string;
  updatedAt: string;
  codex?: DepCompat;
  agy?: DepCompat;
  git?: {exe: string; version: string; checkedAt: string};
}

const versionPattern = /(\d+\.\d+(?:\.\d+)?(?:-[\w.-]+)?)/;
export function parseVersion(raw: string) {
  return raw.match(versionPattern)?.[1] ?? '';
}

export function compareSemver(left: string, right: string): number | null {
  const parse = (v: string) => {
    const m = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(v);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : null;
  };
  const a = parse(left), b = parse(right);
  if (!a || !b) return null;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

export function meetsMinNode(version = process.versions.node, minMajor = 22, minMinor = 14) {
  const [major, minor] = version.split('.').map(Number);
  return major > minMajor || (major === minMajor && minor >= minMinor);
}

export async function readCompat(state: string): Promise<CompatStore> {
  try {
    const data = JSON.parse(await fs.readFile(path.join(state, 'compat.json'), 'utf8'));
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch { /* Missing or malformed compat cache starts fresh. */ }
  return {nodeVersion: process.versions.node, updatedAt: new Date(0).toISOString()};
}

export async function writeCompat(state: string, store: CompatStore) {
  await fs.mkdir(state, {recursive: true});
  const file = path.join(state, 'compat.json');
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    await fs.writeFile(temp, JSON.stringify(store, null, 2) + '\n', {flag: 'wx', mode: 0o600});
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, {force: true});
  }
}

const compatWrites = new Map<string, Promise<unknown>>();
export function updateCompatRecord(state: string, update: (current: CompatStore) => Partial<CompatStore>) {
  const key = path.resolve(state);
  const prev = compatWrites.get(key) ?? Promise.resolve();
  const next = prev.then(async () => {
    const current = await readCompat(key);
    const patch = update(current);
    if (!Object.keys(patch).length) return;
    await writeCompat(key, {...current, ...patch, nodeVersion: process.versions.node, updatedAt: new Date().toISOString()});
  });
  const settled = next.then(() => {}, () => {});
  compatWrites.set(key, settled);
  void settled.finally(() => { if (compatWrites.get(key) === settled) compatWrites.delete(key); });
  return next;
}

const agyMemCache = new Map<string, {mtime: number; until: number; record: DepCompat}>();
const codexMemCache = new Map<string, {mtime: number; until: number; record: DepCompat}>();

export function clearCompatCache() {
  agyMemCache.clear();
  codexMemCache.clear();
}

export function versionChangeExpired(change?: VersionChange) {
  return !!change && !(Date.parse(change.detectedAt) + 24 * 60 * 60 * 1000 > Date.now());
}

export async function dismissVersionChanges(state: string) {
  await updateCompatRecord(state, current => {
    const patch: Partial<CompatStore> = {};
    for (const key of ['codex', 'agy'] as const) {
      const record = current[key];
      if (record && Object.hasOwn(record, 'versionChanged')) {
        const cleared = {...record};
        delete cleared.versionChanged;
        patch[key] = cleared;
      }
    }
    return patch;
  });
  clearCompatCache();
}

async function saveDependencyCompat(state: string, key: 'codex' | 'agy', record: DepCompat, version: string,
    acknowledgeVersionChanges: boolean) {
  await updateCompatRecord(state, current => {
    const previous = current[key];
    if (!acknowledgeVersionChanges && previous?.version && version) {
      if (previous.version !== version) {
        record.versionChanged = {from: previous.version, to: version, detectedAt: new Date().toISOString()};
      } else if (previous.versionChanged && !versionChangeExpired(previous.versionChanged)) {
        record.versionChanged = previous.versionChanged;
      }
    }
    return {[key]: record};
  }).catch(() => { /* A probe can still report compatibility when its cache cannot be written. */ });
}

export async function verifyCodexCompat(
  exe: string,
  cwd: string,
  deadline: number,
  state = stateDir(),
  signal?: AbortSignal,
  invoke = run,
  force = false,
  acknowledgeVersionChanges = false
): Promise<DepCompat> {
  const info = await fs.stat(exe).catch(error => {
    if (invoke !== run && error.code === 'ENOENT') return undefined;
    throw error;
  });
  const mtimeMs = info?.mtimeMs ?? 0;
  const cacheKey = JSON.stringify([path.resolve(state), exe]);
  if (!force && !acknowledgeVersionChanges && info) {
    const cached = codexMemCache.get(cacheKey);
    if (cached?.mtime === mtimeMs && cached.until > Date.now() && !versionChangeExpired(cached.record.versionChanged)) {
      return cached.record;
    }
  }
  const probe = async (args: string[]) => {
    const res = await invoke(exe, args, '', cwd, childEnv('antigravity>codex'), Math.min(15000, deadline - Date.now()), signal);
    if (res.reason) throw Error(res.reason);
    return res;
  };
  const verOut = await probe(['--version']);
  const version = verOut.exitCode === 0 ? parseVersion(verOut.stdout + '\n' + verOut.stderr) : '';
  const auth = await probe(['login', 'status']);
  const chatgptLogin = auth.exitCode === 0 && /^Logged in using ChatGPT\s*$/im.test(auth.stdout + '\n' + auth.stderr);
  const execHelp = await probe(['exec', '--help']);
  const execText = execHelp.exitCode === 0 ? execHelp.stdout + '\n' + execHelp.stderr : '';
  const execFlags = supportsExec(execText);
  const {effort: execEffort, noReadMemories: execNoReadMemories, noSubagents: execNoSubagents,
    webSearch: execWebSearch, fork: execFork} = execOptions(execText);
  const appHelp = await probe(['app-server', '--help']);
  const {available: appServerStdio, ignoreConfig: appServerIgnoreConfig, ignoreRules: appServerIgnoreRules,
    forcedLoginMethod: appServerForcedLoginMethod} = appOptions(appHelp.exitCode === 0 ? appHelp.stdout + '\n' + appHelp.stderr : '');

  const reason = !chatgptLogin ? 'chatgpt_login_required' : !execFlags ? 'unsupported_cli' : undefined;
  const advisories: string[] = [];
  if (appServerStdio && (!appServerIgnoreConfig || !appServerIgnoreRules)) {
    advisories.push('codex_app_server_home_recommended');
  }
  const record: DepCompat = {
    exe,
    mtimeMs,
    version: version || 'unknown',
    checkedAt: new Date().toISOString(),
    status: reason ? 'failed' : 'verified',
    ...(reason ? {reason} : {}),
    ...(advisories.length ? {advisories} : {}),
    capabilities: {
      chatgptLogin,
      execFlags,
      execEffort,
      execNoReadMemories,
      execNoSubagents,
      execWebSearch,
      execFork,
      appServerStdio,
      appServerIgnoreConfig,
      appServerIgnoreRules,
      appServerForcedLoginMethod
    }
  };
  await saveDependencyCompat(state, 'codex', record, version, acknowledgeVersionChanges);
  codexMemCache.delete(cacheKey);
  if (info && record.status === 'verified') {
    codexMemCache.set(cacheKey, {mtime: mtimeMs, until: Date.now() + 60000, record});
  }
  return record;
}

export async function verifyAgyCompat(
  exe: string,
  cwd: string,
  deadline: number,
  state = stateDir(),
  signal?: AbortSignal,
  invoke = run,
  force = false,
  acknowledgeVersionChanges = false,
  probeAcp = false
): Promise<DepCompat> {
  const info = await fs.stat(exe).catch(error => {
    if (invoke !== run && error.code === 'ENOENT') return undefined;
    throw error;
  });
  const mtimeMs = info?.mtimeMs ?? 0;
  const cacheKey = JSON.stringify([path.resolve(state), exe]);
  if (!force && !acknowledgeVersionChanges && !probeAcp && info) {
    const cached = agyMemCache.get(cacheKey);
    if (cached?.mtime === mtimeMs && cached.until > Date.now() && !versionChangeExpired(cached.record.versionChanged)) {
      return cached.record;
    }
  }
  const probe = async (args: string[]) => {
    const res = await invoke(exe, args, '', cwd, {...childEnv('codex>antigravity'),AGY_CLI_DISABLE_AUTO_UPDATE:'true'}, Math.min(10000, deadline - Date.now()), signal);
    if (res.reason) throw Error(res.reason);
    return res;
  };
  const verOut = await probe(['--version']);
  const version = verOut.exitCode === 0 ? parseVersion(verOut.stdout + '\n' + verOut.stderr) : '';
  let helpOk = false;
  let disableSlashCommands = false;
  let noServer = false;
  let acpCommand = false;
  let acpDetails: Record<string, boolean> = {};
  let missingFlags: string[] = [...AGY_REQUIRED_FLAGS];
  if (version) {
    const help = await probe(['--help']);
    const text = help.stdout + '\n' + help.stderr;
    missingFlags = AGY_REQUIRED_FLAGS.filter(flag => !hasFlag(text, flag));
    helpOk = help.exitCode === 0 && missingFlags.length === 0;
    disableSlashCommands = help.exitCode === 0 && text.includes('--disable-slash-commands');
    noServer = help.exitCode === 0 && supportsNoServer(text);
    acpCommand = help.exitCode === 0 && /^\s*acp\b/m.test(text);
    if (probeAcp && helpOk && acpCommand) {
      const acpHelp = await probe([...(noServer ? ['--no-server'] : []), 'acp', '--help']).catch(() => undefined);
      acpDetails = acpOptions(acpHelp?.exitCode === 0 ? acpHelp.stdout + '\n' + acpHelp.stderr : '');
    }
  }
  const reason = !version || !helpOk ? 'agy_policy_unconfirmed' : undefined;
  const advisories: string[] = [];
  const cmp162 = version ? compareSemver(version, '1.6.2') : null;
  if (cmp162 !== null && cmp162 < 0) advisories.push('agy_acp_upgrade_recommended');
  const record: DepCompat = {
    exe,
    mtimeMs,
    version: version || 'unknown',
    checkedAt: new Date().toISOString(),
    status: reason ? 'failed' : 'verified',
    ...(reason ? {reason} : {}),
    ...(advisories.length ? {advisories} : {}),
    capabilities: {
      validVersion: !!version,
      requiredFlags: helpOk,
      streamJson: !missingFlags.includes('--input-format') && !missingFlags.includes('--output-format'),
      sandboxAndSettings: !missingFlags.includes('--sandbox') && !missingFlags.includes('--settings'),
      jsonSchema: !missingFlags.includes('--json-schema'),
      disableSlashCommands,
      noServer,
      acpCommand,
      ...acpDetails
    }
  };
  await saveDependencyCompat(state, 'agy', record, version, acknowledgeVersionChanges);
  agyMemCache.delete(cacheKey);
  if (info && record.status === 'verified') {
    agyMemCache.set(cacheKey, {mtime: mtimeMs, until: Date.now() + 60000, record});
  }
  return record;
}
