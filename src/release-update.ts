import {randomUUID} from 'node:crypto';
import {realpathSync} from 'node:fs';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {activeFile, bridgeEntry, hasRunningLeases, installRoot, isManaged, readVersion, requireStopped, resolvedNodeExe, validVersion, versionDir, withInstallLock} from '../launcher.mjs';
import {bundleName, downloadLimit, openBundle, repository, signatureName} from './release-format.mjs';
import {childEnv, run} from './runner.ts';

const setupRequest = JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/list'}) + '\n';
const missing = (error: NodeJS.ErrnoException) => error.code === 'ENOENT';

export async function versionOf(root: string): Promise<string> {
  const data = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  if (!validVersion(data.version)) throw Error('invalid_package_version');
  return data.version;
}

function newer(candidate: string, current: string) {
  const parts = current.split('.').map(Number);
  for (const [index, value] of candidate.split('.').map(Number).entries()) {
    if (value !== parts[index]) return value > parts[index];
  }
  return false;
}

async function download(url: string, max: number, fetcher: typeof fetch, options: {
  timeoutMs?: number;
  headers?: Record<string, string>;
} = {}): Promise<Buffer> {
  const response = await fetcher(url, {
    ...(options.headers ? {headers: options.headers} : {}),
    signal: AbortSignal.timeout(options.timeoutMs ?? 30_000)
  });
  if (!response.ok || !response.body) throw Error(`release_download_http_${response.status}`);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > max) throw Error('release_download_too_large');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks, bytes);
}

export async function checkForRelease(current: string, fetcher = fetch) {
  const response = await download(`https://api.github.com/repos/${repository}/releases/latest`, 256 * 1024, fetcher, {
    timeoutMs: 15_000,
    headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': `AgyDex/${current}`
    }
  });
  const metadata = JSON.parse(response.toString('utf8'));
  const tag = metadata?.tag_name;
  if (metadata.draft || metadata.prerelease || typeof tag !== 'string' ||
      !tag.startsWith('v') || !validVersion(tag.slice(1))) throw Error('invalid_latest_release');
  const version = tag.slice(1);
  if (newer(version, current) && ![bundleName, signatureName].every(name =>
    Array.isArray(metadata.assets) && metadata.assets.some(asset => asset?.name === name))) {
    throw Error('incomplete_latest_release');
  }
  return {current, latest: version, updateAvailable: newer(version, current)};
}

export async function fetchRelease(version: string, fetcher = fetch) {
  if (!validVersion(version)) throw Error('invalid_release_version');
  const base = `https://github.com/${repository}/releases/download/v${version}/`;
  const headers = {'User-Agent': `AgyDex/${version}`};
  return await Promise.all([
    download(base + bundleName, downloadLimit, fetcher, {timeoutMs: 120_000, headers}),
    download(base + signatureName, 64, fetcher, {timeoutMs: 30_000, headers})
  ] as const);
}

async function atomicWrite(file: string, data: string | Buffer) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    await fs.writeFile(temporary, data, {flag: 'wx', mode: 0o600});
    for (let attempt = 0; ; attempt++) {
      try { await fs.rename(temporary, file); break; }
      catch (error) {
        if (process.platform !== 'win32' || attempt >= 3 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
        await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1)));
      }
    }
  } finally {
    await fs.rm(temporary, {force: true});
  }
}

async function readOptional(file: string) {
  return await fs.readFile(file).catch(error => {
    if (missing(error)) return undefined;
    throw error;
  });
}

async function readStoredRelease(root: string, version: string, key?: Parameters<typeof openBundle>[3]) {
  const dir = path.join(root, 'bundles');
  if (!(await fs.lstat(dir)).isDirectory()) throw Error('invalid_release_bundle_storage');
  const read = async (suffix: string, maxBytes: number) => {
    const file = path.join(dir, version + suffix);
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > maxBytes) throw Error('invalid_release_bundle_storage');
    const handle = await fs.open(file, 'r');
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.size !== stat.size) throw Error('invalid_release_bundle_storage');
      const bytes = Buffer.alloc(stat.size + 1);
      const {bytesRead} = await handle.read(bytes, 0, bytes.length, 0);
      const current = await fs.lstat(file);
      if (bytesRead !== stat.size || !current.isFile() || current.ino !== stat.ino ||
          current.size !== stat.size || current.mtimeMs !== stat.mtimeMs) throw Error('invalid_release_bundle_storage');
      return bytes.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  };
  const [raw, signature] = await Promise.all([read('.json.gz', downloadLimit), read('.sig', 64)]);
  return openBundle(raw, signature, version, key);
}

async function verifyExistingDir(dest: string, expectedFiles: Map<string, Buffer>) {
  let count = 0;
  const expectedDirs = new Set<string>();
  for (const name of expectedFiles.keys()) {
    for (let dir = path.posix.dirname(name); dir !== '.'; dir = path.posix.dirname(dir)) expectedDirs.add(dir);
  }
  const walk = async (relative: string) => {
    const entries = await fs.readdir(path.join(dest, relative), {withFileTypes: true});
    for (const entry of entries) {
      const name = relative ? relative + '/' + entry.name : entry.name;
      const full = path.join(dest, name);
      const stat = await fs.lstat(full);
      if (stat.isSymbolicLink()) throw Error('release_directory_conflict');
      if (stat.isDirectory()) {
        if (!expectedDirs.has(name)) throw Error('release_directory_conflict');
        await walk(name);
      } else if (stat.isFile()) {
        const expected = expectedFiles.get(name);
        if (!expected || stat.size !== expected.length || !(await fs.readFile(full)).equals(expected)) throw Error('release_directory_conflict');
        count++;
      } else {
        throw Error('release_directory_conflict');
      }
    }
  };
  try {
    if (!(await fs.lstat(path.dirname(dest))).isDirectory() || !(await fs.lstat(dest)).isDirectory()) {
      throw Error('release_directory_conflict');
    }
    await walk('');
  } catch (error) {
    if (error.message === 'release_directory_conflict') throw error;
    throw Error('release_directory_conflict');
  }
  if (count !== expectedFiles.size) throw Error('release_directory_conflict');
}

async function pruneOldVersions(root: string, keep: Set<string>) {
  const versions = path.join(root, 'versions');
  const entries = await fs.readdir(versions, {withFileTypes: true}).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || !validVersion(entry.name) || keep.has(entry.name)) continue;
    await fs.rm(path.join(versions, entry.name), {recursive: true, force: true}).catch(() => {});
  }
  const bundles = path.join(root, 'bundles');
  if (!(await fs.lstat(bundles).catch(() => undefined))?.isDirectory()) return;
  for (const entry of await fs.readdir(bundles, {withFileTypes: true}).catch(() => [])) {
    const version = entry.name.replace(/\.(?:json\.gz|sig)$/, '');
    if (!entry.isFile() || version === entry.name || !validVersion(version) || keep.has(version)) continue;
    await fs.rm(path.join(bundles, entry.name), {force: true}).catch(() => {});
  }
}

async function smoke(root: string) {
  const entry = path.join(root, 'antigravity-mcp.ts');
  for (const [tool, args] of [['ask_codex', []], ['ask_agy', ['--client=codex']]] as const) {
    const result = await run(resolvedNodeExe(), ['--experimental-strip-types', entry, ...args],
      setupRequest, root, childEnv('setup'), 10_000);
    if (result.exitCode !== 0 || !JSON.parse(result.stdout)?.result?.tools?.some(item => item.name === tool)) {
      throw Error('release_startup_check_failed');
    }
  }
}

async function replaceActive(root: string, next: {current: string; previous: string | null}, home: string) {
  const nextDir = versionDir(root, next.current);
  const launcherFile = path.join(root, 'launcher.mjs');
  const oldLauncher = await readOptional(launcherFile);
  const newLauncher = await fs.readFile(path.join(nextDir, 'launcher.mjs'));
  const launcherChanged = !oldLauncher || !oldLauncher.equals(newLauncher);

  const plugin = path.join(home, '.gemini', 'config', 'plugins', 'agydex');
  const registered = await fs.readFile(path.join(plugin, 'mcp_config.json'), 'utf8').then(data => {
    const args = JSON.parse(data)?.mcpServers?.codex?.args;
    return Array.isArray(args) && args.some(arg => typeof arg === 'string' &&
      path.relative(arg, launcherFile) === '');
  }).catch(error => {
    if (missing(error) || error instanceof SyntaxError) return false;
    throw error;
  });
  const installedAgent = path.join(plugin, 'agents', 'sub-codex.md');
  const oldAgent = registered ? await readOptional(installedAgent) : undefined;
  const newAgent = registered ? await fs.readFile(path.join(nextDir, '.agents', 'agents', 'sub-codex.md')) : undefined;
  const manifestFile = path.join(plugin, 'plugin.json');
  const oldManifest = registered ? await readOptional(manifestFile) : undefined;
  let newManifest: Buffer | undefined;
  if (oldManifest) {
    try {
      const parsed = JSON.parse(oldManifest.toString('utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.version !== next.current) {
        newManifest = Buffer.from(JSON.stringify({...parsed, version: next.current}, null, 2) + '\n', 'utf8');
      }
    } catch { /* Preserve an unreadable custom manifest rather than failing switch. */ }
  }

  let wroteLauncher = false, wroteAgent = false, wroteManifest = false;
  try {
    if (launcherChanged) {
      await atomicWrite(launcherFile, newLauncher);
      wroteLauncher = true;
    }
    if (newAgent) {
      await fs.mkdir(path.dirname(installedAgent), {recursive: true});
      await atomicWrite(installedAgent, newAgent);
      wroteAgent = true;
    }
    if (newManifest) {
      await atomicWrite(manifestFile, newManifest);
      wroteManifest = true;
    }
    await atomicWrite(activeFile(root), JSON.stringify(next) + '\n');
  } catch (error) {
    if (wroteManifest && oldManifest) await atomicWrite(manifestFile, oldManifest).catch(() => {});
    if (wroteAgent) {
      if (oldAgent) await atomicWrite(installedAgent, oldAgent).catch(() => {});
      else await fs.rm(installedAgent, {force: true}).catch(() => {});
    }
    if (wroteLauncher && oldLauncher) await atomicWrite(launcherFile, oldLauncher).catch(() => {});
    throw error;
  }
}

export async function stageRelease(raw: Buffer, signature: Buffer, expected: string, options: {
  root?: string;
  home?: string;
  key?: Parameters<typeof openBundle>[3];
  allowRunning?: boolean;
  beforeSwitch?: () => Promise<void>;
} = {}) {
  const release = openBundle(raw, signature, expected, options.key);
  const verifiedRaw = Buffer.from(raw);
  const verifiedSignature = Buffer.from(signature);
  const root = options.root ?? installRoot();
  const versions = path.join(root, 'versions');
  const dest = versionDir(root, release.version);
  await fs.mkdir(versions, {recursive: true});
  if (!(await fs.lstat(versions)).isDirectory()) throw Error('release_directory_conflict');
  const staged = await fs.mkdtemp(path.join(versions, '.stage-'));
  try {
    for (const [name, contents] of release.files) {
      const file = path.join(staged, name);
      await fs.mkdir(path.dirname(file), {recursive: true});
      await fs.writeFile(file, contents, {flag: 'wx'});
    }
    await smoke(staged);
    await withInstallLock(root, async () => {
      const keepExistingVersions = options.allowRunning
        ? await hasRunningLeases(root)
        : (await requireStopped(root), false);
      const active = await readVersion(root).catch(error => {
        if (missing(error)) return null;
        throw error;
      });
      if (active && active.current !== release.version && !newer(release.version, active.current)) {
        throw Error('release_downgrade_use_rollback');
      }
      const existing = await fs.lstat(dest).catch(error => {
        if (missing(error)) return null;
        throw error;
      });
      if (existing) {
        await verifyExistingDir(dest, release.files);
      } else {
        await fs.rename(staged, dest);
      }
      const bundles = path.join(root, 'bundles');
      await fs.mkdir(bundles, {recursive: true});
      if (!(await fs.lstat(bundles)).isDirectory()) throw Error('invalid_release_bundle_storage');
      const stored = existing ? await readStoredRelease(root, release.version, options.key).catch(() => undefined) : undefined;
      // Keep a valid pair intact across retries of the same release.
      if (!stored || stored.files.size !== release.files.size ||
          [...stored.files].some(([name, bytes]) => !release.files.get(name)?.equals(bytes))) {
        await atomicWrite(path.join(bundles, release.version + '.json.gz'), verifiedRaw);
        await atomicWrite(path.join(bundles, release.version + '.sig'), verifiedSignature);
      }
      await options.beforeSwitch?.();
      if (active?.current !== release.version) {
        const next = {current: release.version, previous: active?.current ?? null};
        await replaceActive(root, next, options.home ?? os.homedir());
        if (!keepExistingVersions) {
          await pruneOldVersions(root, new Set([next.current, ...(next.previous ? [next.previous] : [])]));
        }
      } else {
        const launcherFile = path.join(root, 'launcher.mjs');
        const oldLauncher = await readOptional(launcherFile);
        const newLauncher = release.files.get('launcher.mjs');
        if (newLauncher && (!oldLauncher || !oldLauncher.equals(newLauncher))) {
          await atomicWrite(launcherFile, newLauncher);
        }
      }
    });
  } finally {
    await fs.rm(staged, {recursive: true, force: true});
  }
  return release.version;
}

export async function rollback(root = installRoot(), home = os.homedir(), key?: Parameters<typeof openBundle>[3]) {
  return await withInstallLock(root, async () => {
    await requireStopped(root);
    const {current, previous} = await readVersion(root);
    if (!previous) throw Error('no_previous_release');
    const release = await readStoredRelease(root, previous, key);
    const previousDir = versionDir(root, previous);
    await verifyExistingDir(previousDir, release.files);
    await smoke(previousDir);
    await replaceActive(root, {current: previous, previous: current}, home);
    return previous;
  });
}

export type UpdateMode = 'release' | 'git' | 'none';

export interface SourceUpdateResult {
  mode: 'git';
  updated: boolean;
  previousVersion: string;
  currentVersion: string;
  previousCommit: string;
  currentCommit: string;
  pluginSynced: boolean;
}

function canonicalPath(target: string) {
  try { return realpathSync.native(target); }
  catch { return realpathSync(target); }
}

function samePath(a: string, b: string) {
  return path.relative(canonicalPath(a), canonicalPath(b)) === '';
}

function matchesEntryPath(candidate: string, entryFile: string) {
  if (!path.isAbsolute(candidate)) return false;
  if (path.relative(candidate, entryFile) === '') return true;
  try { return samePath(candidate, entryFile); }
  catch { return false; }
}

async function findGitExe(): Promise<string | undefined> {
  const exe = process.platform === 'win32' ? 'git.exe' : 'git';
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(item => path.isAbsolute(item))) {
    const candidate = path.join(dir, exe);
    if ((await fs.stat(candidate).catch(() => undefined))?.isFile()) return candidate;
  }
  return undefined;
}

export async function detectUpdateMode(repoRoot: string, managed = isManaged(repoRoot)): Promise<UpdateMode> {
  if (managed) return 'release';
  const gitEntry = await fs.lstat(path.join(repoRoot, '.git')).catch(error => {
    if (missing(error)) return null;
    throw error;
  });
  return gitEntry && (gitEntry.isDirectory() || gitEntry.isFile()) ? 'git' : 'none';
}

async function syncInstalledPlugin(sourceDir: string, entryFile: string, version: string, home: string): Promise<boolean> {
  const plugin = path.join(home, '.gemini', 'config', 'plugins', 'agydex');
  const pluginStat = await fs.lstat(plugin).catch(error => {
    if (missing(error)) return null;
    throw error;
  });
  if (!pluginStat?.isDirectory()) return false;
  const mcpFile = path.join(plugin, 'mcp_config.json');
  const mcpStat = await fs.lstat(mcpFile).catch(error => {
    if (missing(error)) return null;
    throw error;
  });
  if (!mcpStat?.isFile()) return false;
  const registered = await fs.readFile(mcpFile, 'utf8').then(data => {
    const args = JSON.parse(data)?.mcpServers?.codex?.args;
    return Array.isArray(args) && args.some(arg => typeof arg === 'string' && matchesEntryPath(arg, entryFile));
  }).catch(error => {
    if (missing(error) || error instanceof SyntaxError) return false;
    throw error;
  });
  if (!registered) return false;

  const agentsDir = path.join(plugin, 'agents');
  const agentsStat = await fs.lstat(agentsDir).catch(error => {
    if (missing(error)) return null;
    throw error;
  });
  if (agentsStat && !agentsStat.isDirectory()) return false;

  const installedAgent = path.join(agentsDir, 'sub-codex.md');
  const existingAgentStat = await fs.lstat(installedAgent).catch(error => {
    if (missing(error)) return null;
    throw error;
  });
  if (existingAgentStat && !existingAgentStat.isFile()) return false;

  let synced = false;
  const newAgent = await readOptional(path.join(sourceDir, '.agents', 'agents', 'sub-codex.md'));
  const oldAgent = existingAgentStat ? await readOptional(installedAgent) : undefined;
  if (newAgent && (!oldAgent || !oldAgent.equals(newAgent))) {
    await fs.mkdir(agentsDir, {recursive: true});
    await atomicWrite(installedAgent, newAgent);
    synced = true;
  }

  const manifestFile = path.join(plugin, 'plugin.json');
  const manifestStat = await fs.lstat(manifestFile).catch(error => {
    if (missing(error)) return null;
    throw error;
  });
  if (manifestStat?.isFile()) {
    const oldManifest = await readOptional(manifestFile);
    if (oldManifest) {
      try {
        const parsed = JSON.parse(oldManifest.toString('utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.version !== version) {
          const newManifest = Buffer.from(JSON.stringify({...parsed, version}, null, 2) + '\n', 'utf8');
          await atomicWrite(manifestFile, newManifest);
          synced = true;
        }
      } catch { /* Preserve an unreadable custom manifest rather than failing update. */ }
    }
  }
  return synced;
}

export async function updateSourceRepo(repoRoot: string, options: {
  home?: string;
  signal?: AbortSignal;
  gitExe?: string | null;
  invoke?: typeof run;
  beforeMerge?: () => Promise<void>;
} = {}): Promise<SourceUpdateResult> {
  const git = options.gitExe === undefined ? await findGitExe() : options.gitExe;
  if (!git) throw Error('git_not_found');
  const invoke = options.invoke ?? run;
  const nullDev = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const env: NodeJS.ProcessEnv = {
    ...childEnv('setup'),
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GIT_LFS_SKIP_SMUDGE: '1'
  };
  const baseArgs = [
    '-c', 'core.fsmonitor=false',
    '-c', 'core.hooksPath=' + nullDev,
    '-c', 'protocol.ext.allow=never',
    '-c', 'submodule.recurse=false',
    '-C', repoRoot
  ];
  const execGit = async (extra: string[], timeoutMs = 15_000) => {
    const res = await invoke(git, [...baseArgs, ...extra], '', repoRoot, env, timeoutMs, options.signal);
    if (res.reason) throw Error(res.reason);
    return res;
  };

  const top = await execGit(['--no-optional-locks', 'rev-parse', '--show-toplevel']);
  if (top.exitCode !== 0 || !top.stdout.trim()) throw Error('source_not_git_repo');
  try {
    if (!samePath(top.stdout.trim(), repoRoot)) throw Error('source_not_git_repo');
  } catch {
    throw Error('source_not_git_repo');
  }

  const branchRes = await execGit(['--no-optional-locks', 'symbolic-ref', '--quiet', '--short', 'HEAD']);
  const branch = branchRes.exitCode === 0 ? branchRes.stdout.trim() : '';
  if (!branch) throw Error('git_detached_head');

  const upstreamRes = await execGit(['--no-optional-locks', 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  if (upstreamRes.exitCode !== 0 || !upstreamRes.stdout.trim()) throw Error('git_no_upstream');

  const remoteRes = await execGit(['--no-optional-locks', 'config', '--get', `branch.${branch}.remote`]);
  const remote = remoteRes.exitCode === 0 ? remoteRes.stdout.trim() : '';
  if (!remote) throw Error('git_no_upstream');

  const statusRes = await execGit(['--no-optional-locks', 'status', '--porcelain', '--untracked-files=no']);
  if (statusRes.exitCode !== 0) throw Error('source_not_git_repo');
  if (statusRes.stdout.trim()) throw Error('git_dirty_worktree');

  const previousVersion = await versionOf(repoRoot);
  const headBefore = await execGit(['--no-optional-locks', 'rev-parse', 'HEAD']);
  if (headBefore.exitCode !== 0 || !headBefore.stdout.trim()) throw Error('source_not_git_repo');
  const previousFull = headBefore.stdout.trim();
  const previousCommit = previousFull.slice(0, 7);

  if (remote !== '.') {
    const fetchRes = await execGit(['fetch', '--no-tags', '--', remote], 60_000);
    if (fetchRes.exitCode !== 0) throw Error('git_fetch_failed');
  }

  const upstreamShaRes = await execGit(['--no-optional-locks', 'rev-parse', '@{u}']);
  if (upstreamShaRes.exitCode !== 0 || !upstreamShaRes.stdout.trim()) throw Error('git_no_upstream');
  const upstreamFull = upstreamShaRes.stdout.trim();
  if (upstreamFull === previousFull) {
    return {
      mode: 'git',
      updated: false,
      previousVersion,
      currentVersion: previousVersion,
      previousCommit,
      currentCommit: previousCommit,
      pluginSynced: false
    };
  }

  const ancestorRes = await execGit(['--no-optional-locks', 'merge-base', '--is-ancestor', 'HEAD', '@{u}']);
  if (ancestorRes.exitCode !== 0) throw Error('git_not_fast_forward');

  await options.beforeMerge?.();

  const mergeRes = await execGit(['merge', '--ff-only', '--no-stat', '@{u}'], 30_000);
  if (mergeRes.exitCode !== 0) throw Error('git_merge_failed');

  const headAfter = await execGit(['--no-optional-locks', 'rev-parse', 'HEAD']);
  const currentFull = headAfter.exitCode === 0 && headAfter.stdout.trim() ? headAfter.stdout.trim() : upstreamFull;
  const currentCommit = currentFull.slice(0, 7);
  const currentVersion = await versionOf(repoRoot);
  const pluginSynced = await syncInstalledPlugin(repoRoot, bridgeEntry(repoRoot), currentVersion, options.home ?? os.homedir())
    .catch(() => false);
  return {
    mode: 'git',
    updated: true,
    previousVersion,
    currentVersion,
    previousCommit,
    currentCommit,
    pluginSynced
  };
}
