import os from 'node:os';
import path from 'node:path';
import {lstat, readFile} from 'node:fs/promises';
import {AppServerAdapter} from './adapters/codex-app-server.ts';
import {findCodex, findAgy, type Config} from './config.ts';
import {childEnv, run} from './runner.ts';

interface Model {
  id: string;
  label: string;
  efforts?: string[];
  contextWindow?: number;
}

export interface ProviderModelCatalog {
  models: Model[];
  efforts: string[];
  stale?: boolean;
  source: 'cache' | 'cli' | 'fallback';
}

interface CodexCacheOptions {
  appServerHome?: string;
  codexHomeDirs?: readonly string[];
}

export interface ModelDiscoveryOptions extends CodexCacheOptions {
  config?: Config;
  listCodexModels?: (config: Config) => Promise<ServerModel[]>;
  runAgyModels?: (config: Config) => Promise<string>;
}

const codexFallbackEfforts = ['low', 'medium', 'high', 'xhigh'];

function catalog(models: Model[], efforts: string[], source: ProviderModelCatalog['source']): ProviderModelCatalog {
  const entries = new Map(models.map(model => [model.id, model]));
  return {models: [...entries.values()], efforts: [...new Set(efforts)], source};
}

interface ServerModel {
  model: string;
  displayName?: string;
  hidden?: boolean;
  supportedReasoningEfforts?: {reasoningEffort: string}[];
}

async function listCodexModels(config: Config): Promise<ServerModel[]> {
  // Use the same isolated, authenticated server as delegation. Never create a thread.
  if (!config.appServerHome || config.adapter === 'exec') return [];
  const adapter = new AppServerAdapter(await findCodex(config), false, {
    home: config.appServerHome, authMode: config.codexAuthMode
  });
  try { return await adapter.listModels(Date.now() + 8000); }
  finally { await adapter.close(); }
}

async function discoverCodex(options: ModelDiscoveryOptions, config: Config) {
  const cache = {appServerHome: options.appServerHome ?? config.appServerHome, codexHomeDirs: options.codexHomeDirs};
  try {
    const list = options.listCodexModels ?? (options.codexHomeDirs ? undefined : listCodexModels);
    const rows = await list?.(config) ?? [];
    const models: Model[] = [];
    for (const row of rows) {
      if (row?.hidden || typeof row?.model !== 'string' || !row.model.trim()) continue;
      const id = row.model.trim();
      const label = typeof row.displayName === 'string' ? row.displayName.trim() : '';
      const levels = Array.isArray(row.supportedReasoningEfforts) ? row.supportedReasoningEfforts : [];
      const efforts = [...new Set(levels.map(e => e?.reasoningEffort)
        .filter(e => typeof e === 'string' && /^[a-z]{1,16}$/.test(e)))];
      models.push({id, label: label || id,
        ...(efforts?.length ? {efforts} : {})});
    }
    if (models.length) {
      const efforts = models.flatMap(m => m.efforts ?? []);
      return catalog(models, efforts.length ? efforts : codexFallbackEfforts, 'cli');
    }
  } catch { /* Older or unavailable servers can still have a valid local cache. */ }
  return readCodexModels(cache);
}

interface CodexCacheEntry {
  slug?: unknown;
  visibility?: unknown;
  display_name?: unknown;
  supported_reasoning_levels?: unknown;
  context_window?: unknown;
}

function cacheUpdatedAt(fetchedAt: unknown, fallbackMs: number) {
  if (typeof fetchedAt === 'string' && fetchedAt.trim()) {
    const parsed = Date.parse(fetchedAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallbackMs;
}

function cacheFiles({appServerHome, codexHomeDirs = [path.join(os.homedir(), '.codex')]}: CodexCacheOptions) {
  const dirs = appServerHome ? [appServerHome, ...codexHomeDirs] : codexHomeDirs;
  return [...new Set(dirs)].map(dir => path.join(dir, 'models_cache.json'));
}

export async function codexCacheSignature(options: CodexCacheOptions) {
  const stamps = await Promise.all(cacheFiles(options).map(async file => {
    try {
      const stat = await lstat(file);
      return stat.isFile() ? [stat.mtimeMs, stat.size, stat.ino] : null;
    } catch { return null; }
  }));
  return JSON.stringify(stamps);
}

async function readCodexCaches(options: CodexCacheOptions) {
  const caches: {models: CodexCacheEntry[]; updatedAt: number; index: number}[] = [];
  let index = 0;
  for (const file of cacheFiles(options)) {
    try {
      const stat = await lstat(file);
      if (!stat.isFile()) continue;
      const cache = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
      if (Array.isArray(cache?.models)) {
        caches.push({models: cache.models, updatedAt: cacheUpdatedAt(cache.fetched_at, stat.mtimeMs), index: index++});
      }
    } catch { /* Try the next cache if this one is unavailable or invalid. */ }
  }
  caches.sort((a, b) => b.updatedAt - a.updatedAt || a.index - b.index);
  return caches.map(cache => cache.models);
}

function validContextWindow(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

export async function readCodexContextWindows(options: CodexCacheOptions = {}): Promise<Record<string, number>> {
  const windows = new Map<string, number>();
  for (const entries of await readCodexCaches(options)) {
    for (const entry of entries) {
      if (typeof entry?.slug === 'string' && entry.slug.trim() && validContextWindow(entry.context_window) && !windows.has(entry.slug)) {
        windows.set(entry.slug, entry.context_window);
      }
    }
  }
  return Object.fromEntries(windows);
}

async function readCodexModels(options: CodexCacheOptions): Promise<ProviderModelCatalog> {
  for (const entries of await readCodexCaches(options)) {
    const models: Model[] = [];
    for (const entry of entries) {
      if (entry?.visibility === 'hide' || typeof entry?.slug !== 'string' || !entry.slug.trim()) continue;
      const label = typeof entry.display_name === 'string' && entry.display_name.trim() ? entry.display_name : entry.slug;
      const efforts = Array.isArray(entry.supported_reasoning_levels)
        ? [...new Set<string>(entry.supported_reasoning_levels.flatMap(level =>
          typeof level?.effort === 'string' && level.effort ? [level.effort] : []))]
        : [];
      const contextWindow = entry.context_window;
      models.push({id: entry.slug, label, ...(efforts.length ? {efforts} : {}),
        ...(validContextWindow(contextWindow) ? {contextWindow} : {})});
    }
    if (models.length) {
      const efforts = models.flatMap(model => model.efforts ?? []);
      return catalog(models, efforts.length ? efforts : codexFallbackEfforts, 'cache');
    }
  }
  return catalog([], codexFallbackEfforts, 'fallback');
}

async function invokeAgyModels(config: Config): Promise<string> {
  const exe = await findAgy(config);
  const result = await run(exe, ['models'], '', os.tmpdir(), childEnv('models'), 8000);
  return result.exitCode === 0 && !result.reason ? result.stdout : '';
}

async function readAgyModels(config: Config, invoke: (config: Config) => Promise<string>): Promise<ProviderModelCatalog> {
  const models: Model[] = [];
  try {
    for (const line of (await invoke(config)).split(/\r?\n/)) {
      if (!line.trim() || /^\s*Fetching\b/i.test(line)) continue;
      const separator = line.indexOf('\t');
      if (separator < 0) continue;
      const id = line.slice(0, separator).trim();
      const label = line.slice(separator + 1).trim();
      if (id) models.push({id, label: label || id});
    }
  } catch { /* A missing CLI or failed listing leaves automatic selection available. */ }
  return catalog(models, [], models.length ? 'cli' : 'fallback');
}

export async function discoverModels(options: ModelDiscoveryOptions = {}): Promise<{codex: ProviderModelCatalog; agy: ProviderModelCatalog}> {
  const config = options.config ?? {};
  const [codex, agy] = await Promise.all([
    discoverCodex(options, config),
    readAgyModels(config, options.runAgyModels ?? invokeAgyModels)
  ]);
  return {codex, agy};
}
