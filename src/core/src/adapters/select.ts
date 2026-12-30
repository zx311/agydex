import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {AppServerAdapter} from './codex-app-server.ts';
import {createExecAdapter} from './codex-exec.ts';
import {acpSettings, AgyAcpAdapter} from './agy-acp.ts';
import {createAgyAdapter} from './agy.ts';
import type {ExecRequest, BridgeRequest, BridgeAdapter, CodexAdapter} from './types.ts';
import type {Config} from '../config.ts';

interface PooledAdapter {
  isDead(): boolean;
  close(): Promise<void>;
}

type IdlePool<T> = Map<string, {exe: string; mtime: number; adapter: T; owner?:string}>;
const MAX_IDLE_SERVERS = 4;
export function createPool() {
  const idleAppServers: IdlePool<AppServerAdapter> = new Map();
  const idleAcpServers: IdlePool<AgyAcpAdapter> = new Map();
  const activeServers = new Set<PooledAdapter>();
  let generation = 0;

  function evictStaleIdle<T extends PooledAdapter>(pool: IdlePool<T>, exe: string, mtime: number) {
    for (const [key, entry] of pool) {
      if ((entry.exe === exe && entry.mtime !== mtime) || entry.adapter.isDead()) {
        pool.delete(key);
        void entry.adapter.close().catch(() => {});
      }
    }
  }

  function leasePooled<T extends PooledAdapter>(
    pool: IdlePool<T>, exe: string,
    key: string,
    mtime: number,
    create: () => T, owner?:string
  ) {
    evictStaleIdle(pool, exe, mtime);
    const cached = pool.get(key);
    let adapter: T;
    if (cached && !cached.adapter.isDead()) {
      pool.delete(key);
      adapter = cached.adapter;
    } else {
      adapter = create();
    }
    const leaseGen = generation;
    activeServers.add(adapter);
    let released = false;
    const release = async () => {
      if (released) return;
      released = true;
      activeServers.delete(adapter);
      if (leaseGen !== generation || adapter.isDead() || pool.has(key)) {
        await adapter.close().catch(() => {});
        return;
      }
      while (pool.size >= MAX_IDLE_SERVERS) {
        const oldestKey = pool.keys().next().value!;
        const oldest = pool.get(oldestKey)!;
        pool.delete(oldestKey);
        void oldest.adapter.close().catch(() => {});
      }
      pool.set(key, {exe, mtime, adapter, owner});
    };
    return {adapter, release};
  }

  async function closeServers() {
    generation++;
    const closing: Promise<void>[] = [];
    for (const {adapter} of idleAppServers.values()) closing.push(adapter.close());
    idleAppServers.clear();
    for (const {adapter} of idleAcpServers.values()) closing.push(adapter.close());
    idleAcpServers.clear();
    for (const adapter of activeServers) closing.push(adapter.close());
    activeServers.clear();
    await Promise.allSettled(closing);
  }

  async function releaseIdleAgy(owner:string, keep?:string) {
    for(const [key,entry] of idleAcpServers){
      if(entry.owner!==owner||key===keep)continue;
      idleAcpServers.delete(key);
      await entry.adapter.close();
    }
  }

  async function selectAgyAdapter(config: Config, exe: string, state: string, cwd: string, deadline: number, signal?: AbortSignal,
      supplied?: {acp?: BridgeAdapter; print?: BridgeAdapter; createAcp?: () => AgyAcpAdapter}, request?: BridgeRequest): Promise<{adapter: BridgeAdapter; fallbackReason?: string; release?: () => Promise<void>}> {
    const strategy = config.agyAdapter ?? 'auto';
    const printAdapter = supplied?.print ?? createAgyAdapter(exe, state);
    let fallbackReason: string | undefined;
    if (strategy !== 'print') {
      let acp = supplied?.acp;
      let release: (() => Promise<void>) | undefined;
      if (!acp) {
        const mtime = (await fs.stat(exe)).mtimeMs;
        // Native sessions may change sandbox. Never share their writer across conversations.
        const native=(request as ExecRequest)?.native;
        const owner=native ? request?.conversationId : undefined;
        const key = JSON.stringify([exe,mtime,acpSettings(request),owner,owner&&cwd]);
        if(owner)await releaseIdleAgy(owner,key);
        const leased = leasePooled(idleAcpServers, exe, key, mtime, supplied?.createAcp ?? (() => new AgyAcpAdapter(exe)),owner);
        acp = leased.adapter;
        const transient=owner && (request?.allowWrite || (Object.hasOwn(native!,'project') && native!.project!==request?.projectDir));
        release = async () => {
          if(transient)await leased.adapter.close();
          await leased.release();
        };
      }
      try {
        await acp.prepare?.(cwd, deadline, signal, request);
        return {adapter: acp, fallbackReason, ...(release ? {release} : {})};
      } catch (error) {
        await release?.();
        if (strategy !== 'auto' || signal?.aborted || Date.now() >= deadline || error.message === 'cleanup_failed') throw error;
        fallbackReason = /^[a-z_]+$/.test(error.message) ? error.message : 'agy_acp_unavailable';
      }
    }
    await printAdapter.prepare?.(cwd, deadline, signal);
    return {adapter: printAdapter, fallbackReason};
  }

  async function selectAdapter(config: Config, exe: string, write: boolean, cwd: string, deadline: number,
      signal?: AbortSignal, requireApp = false, supplied?: {app?:CodexAdapter; exec?:CodexAdapter; createApp?: () => AppServerAdapter}, resumeHome?: string): Promise<{adapter: CodexAdapter; fallbackReason?: string; release?: () => Promise<void>}> {
    const authMode = config.codexAuthMode ?? 'chatgpt';
    const exec = supplied?.exec ?? createExecAdapter(exe, undefined, authMode);
    let strategy = config.adapter ?? 'auto';
    const defaultHome = path.join(os.homedir(),'.codex');
    const execCanResume = !resumeHome || !path.relative(defaultHome,resumeHome);
    const appCanResume = !resumeHome || !path.relative(config.appServerHome || defaultHome,resumeHome);
    if (strategy === 'auto' && !requireApp && !appCanResume && execCanResume) strategy = 'exec';
    if (strategy === 'exec' ? !execCanResume : !appCanResume) throw Error('session_store_mismatch');
    let fallbackReason: string | undefined;
    if (strategy !== 'exec') {
      let app = supplied?.app;
      let release: (() => Promise<void>) | undefined;
      if (!app) {
        const mtime = (await fs.stat(exe)).mtimeMs;
        const key = JSON.stringify([write, exe, mtime, config.appServerHome || undefined, authMode]);
        const leased = leasePooled(idleAppServers, exe, key, mtime, supplied?.createApp ?? (() => new AppServerAdapter(exe, write, {home: config.appServerHome, authMode})));
        app = leased.adapter;
        release = leased.release;
      }
      try {
        await app.prepare?.(cwd,deadline,signal);
        return {adapter:app,fallbackReason,...(release ? {release} : {})};
      } catch (error) {
        await release?.();
        if (strategy !== 'auto' || requireApp || !execCanResume || signal?.aborted || Date.now() >= deadline ||
            ['cleanup_failed','windows_sandbox_setup_required','windows_sandbox_readiness_unavailable'].includes(error.message)) throw error;
        fallbackReason = /^[a-z_]+$/.test(error.message) ? error.message : 'app_server_unavailable';
      }
    } else if (requireApp) throw Error('app_server_required');
    await exec.prepare?.(cwd,deadline,signal);
    return {adapter:exec,fallbackReason};
  }
  return {closeServers,releaseIdleAgy,selectAgyAdapter,selectAdapter};
}

export const {closeServers,selectAgyAdapter,selectAdapter} = createPool();
