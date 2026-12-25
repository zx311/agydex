import {createHash,randomUUID} from 'node:crypto';
import path from 'node:path';
import {mkdirSync,readFileSync,writeFileSync,renameSync,rmSync} from 'node:fs';
import {stateDir} from './state.ts';
import type {Provider} from './adapters/types.ts';

export const ASYNC_DEFAULT_TIMEOUT_MS = 1_200_000;
// Provider names identify the child. Leave 10s below the observed host RPC deadlines.
export const jobWaitLimit = (provider: Provider) => provider === 'agy' ? 290000 : 170000;
export const MIN_JOB_WAIT_MS = 100;
const MAX_RETAINED_JOBS = 32;
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

export type JobAction = 'status' | 'join' | 'wait' | 'cancel' | 'list';
export interface JobRequest {
  action: JobAction;
  jobId?: string;
  waitMs?: number;
  conversationId?: string;
}

interface JobRecord {
  jobId: string;
  provider: Provider;
  mode: string;
  conversationId?: string;
  timeoutMs: number;
  status: 'running' | 'done';
  startedAt: string;
  startedMs: number;
  finishedAt?: string;
  elapsedMs?: number;
  fingerprint:string;
  controller: AbortController;
  done: Promise<void>;
  result?: any;
}

export function validateJobRequest(value: unknown, provider: Provider = 'codex'): JobRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('invalid_arguments');
  const r = value as Record<string, unknown>;
  if (Object.keys(r).some(key => !['action', 'jobId', 'waitMs', 'conversationId'].includes(key))) throw Error('invalid_arguments');
  if (r.action !== 'join' && r.action !== 'status' && r.action !== 'wait' && r.action !== 'cancel' && r.action !== 'list')
    throw Error('invalid_arguments');
  let conversationId: string | undefined;
  if (r.conversationId !== undefined) {
    if (typeof r.conversationId !== 'string' || !uuid.test(r.conversationId)) throw Error('invalid_conversation');
    conversationId = r.conversationId.toLowerCase();
  }
  const withConv = conversationId ? {conversationId} : {};
  if (r.action === 'list') {
    if (r.jobId !== undefined || r.waitMs !== undefined) throw Error('invalid_arguments');
    return {action: 'list', ...withConv};
  }
  if (typeof r.jobId !== 'string' || !uuid.test(r.jobId)) throw Error('invalid_job_id');
  if (r.action === 'wait') {
    if (r.waitMs !== undefined && (!Number.isInteger(r.waitMs) || (r.waitMs as number) < MIN_JOB_WAIT_MS || (r.waitMs as number) > jobWaitLimit(provider)))
      throw Error('invalid_wait');
    return {action: 'wait', jobId: r.jobId, ...(r.waitMs !== undefined ? {waitMs: r.waitMs as number} : {}), ...withConv};
  }
  if (r.waitMs !== undefined) throw Error('invalid_arguments');
  return {action: r.action, jobId: r.jobId, ...withConv};
}

function waitFor(done: Promise<void>, ms: number | undefined, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>(resolve => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = ms === undefined ? undefined : setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, {once: true});
    done.then(finish, finish);
  });
}

export class JobManager {
  private jobs = new Map<string, JobRecord>();

  private receipts: string;
  constructor(state = stateDir()) {this.receipts = path.join(state,'requests');}

  private jobKey(provider: Provider, jobId: string) {
    return provider + ':' + jobId;
  }

  private receipt(provider:Provider,id:string) {
    if (!uuid.test(id)) throw Error('invalid_request_key');
    return path.join(this.receipts,provider+'-'+id.toLowerCase());
  }

  private recover(provider: Provider, jobId: string, conversationId?: string, starting = false) {
    // A mismatched receipt must still reserve its key, even if only .done remains.
    const mismatch = starting ? {status:'request_key_conflict' as const, jobId} : {status:'job_not_found' as const, jobId};
    const file = this.receipt(provider, jobId);
    const missing = {status:'job_not_found' as const, jobId};
    const reserved = {status:'recovery_only' as const, jobId};
    // Older reservations contained only the fingerprint. A new reservation also
    // checks the owner before a worker publishes the completion record.
    let owner: string | undefined;
    let exists = false;
    try {
      const data = readFileSync(file,'utf8');
      exists = true;
      owner = data.split(':')[1]?.toLowerCase();
      if (owner && owner !== conversationId) return mismatch;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    try {
      const meta = JSON.parse(readFileSync(file + '.done','utf8'));
      if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return reserved;
      const {conversationId: saved, ...summary} = meta;
      if (saved !== undefined && (typeof saved !== 'string' || saved.toLowerCase() !== conversationId)) return mismatch;
      return {...summary, ...reserved};
    } catch (error) {
      if (error.code === 'ENOENT') return exists ? reserved : missing;
      if (error instanceof SyntaxError) return reserved;
      throw error;
    }
  }

  private matchesReceipt(receipt: string, fingerprint: string, owner?: string) {
    try {
      const stored = readFileSync(receipt, 'utf8');
      return stored === fingerprint || (!!owner && stored === fingerprint + ':' + owner);
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  }

  private prune() {
    if (this.jobs.size <= MAX_RETAINED_JOBS) return;
    for (const [id, job] of this.jobs) {
      if (this.jobs.size <= MAX_RETAINED_JOBS) break;
      if (job.status === 'done') this.jobs.delete(id);
    }
  }

  private snapshot(job: JobRecord) {
    const elapsedMs = job.elapsedMs ?? (Date.now() - job.startedMs);
    if (job.status === 'done') {
      return {
        status: 'done' as const,
        jobId: job.jobId,
        provider: job.provider,
        mode: job.mode,
        startedAt: job.startedAt,
        finishedAt: job.finishedAt,
        elapsedMs,
        result: job.result
      };
    }
    return {
      status: 'running' as const,
      jobId: job.jobId,
      provider: job.provider,
      mode: job.mode,
      startedAt: job.startedAt,
      timeoutMs: job.timeoutMs,
      elapsedMs
    };
  }

  start(provider: Provider, mode: string, timeoutMs: number, run: (signal: AbortSignal) => Promise<any>, key: string, signature:string, conversationId?: string) {
    const jobId = key.toLowerCase();
    const owner = typeof conversationId === 'string' && uuid.test(conversationId) ? conversationId.toLowerCase() : undefined;
    const receipt = this.receipt(provider,jobId);
    const fingerprint = createHash('sha256').update(signature).digest('hex');
    const conflict = {status:'request_key_conflict' as const,jobId};
    const existing = this.jobs.get(this.jobKey(provider, jobId));
    if (existing && existing.provider === provider) {
      if (existing.conversationId !== owner || existing.fingerprint !== fingerprint) return conflict;
      // Allow retrying with the same key when the prior attempt failed before dispatch (e.g. bridge_busy).
      if (existing.status === 'done' && existing.result?.dispatched === false) {
        this.jobs.delete(this.jobKey(provider, jobId));
        try { rmSync(receipt, {force: true}); } catch {}
        try { rmSync(receipt + '.done', {force: true}); } catch {}
      } else {
        return this.snapshot(existing);
      }
    }
    const recovered = this.recover(provider,jobId,owner,true);
    if (recovered.status === 'request_key_conflict') return conflict;
    if (recovered.status !== 'job_not_found') {
      if (!this.matchesReceipt(receipt, fingerprint, owner)) return conflict;
      if ((recovered as any).dispatched === false) {
        try { rmSync(receipt, {force: true}); } catch {}
        try { rmSync(receipt + '.done', {force: true}); } catch {}
      } else {
        return recovered;
      }
    }
    if ([...this.jobs.values()].filter(job => job.status === 'running').length >= MAX_RETAINED_JOBS) return {status:'queue_full' as const};
    mkdirSync(this.receipts,{recursive:true});
    try {writeFileSync(receipt,owner ? fingerprint + ':' + owner : fingerprint,{flag:'wx',mode:0o600});}
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      return this.matchesReceipt(receipt, fingerprint, owner) ? this.recover(provider,jobId,owner,true) : conflict;
    }
    const startedMs = Date.now();
    const startedAt = new Date(startedMs).toISOString();
    const controller = new AbortController();
    const record: JobRecord = {
      jobId,
      provider,
      mode,
      ...(owner ? {conversationId: owner} : {}),
      timeoutMs,
      status: 'running',
      startedAt,
      startedMs,
      fingerprint,controller,
      done: Promise.resolve()
    };
    record.done = Promise.resolve()
      .then(() => run(controller.signal))
      .catch(() => ({status: 'local_error', mode, dispatched: false}))
      .then(result => {
        record.status = 'done';
        record.result = result;
        record.finishedAt = new Date().toISOString();
        record.elapsedMs = Date.now() - startedMs;
        const meta = {
          resultStatus:/^[a-z_]+$/.test(result?.status) ? result.status : 'local_error',
          ...(typeof result?.dispatched === 'boolean' ? {dispatched: result.dispatched} : {}),
          ...(owner ? {conversationId: owner} : {}),
          runId:uuid.test(result?.runId) ? result.runId : undefined,
          sessionId:uuid.test(result?.sessionId) ? result.sessionId : undefined
        };
        const temp = receipt+'.'+randomUUID()+'.tmp';
        try {
          writeFileSync(temp,JSON.stringify(meta),{flag:'wx',mode:0o600});
          renameSync(temp,receipt+'.done');
        } catch { /* Original reservation still prevents replay. */ }
        finally {try {rmSync(temp,{force:true});} catch { /* Preserve completed result in memory. */ }}
        this.prune();
      });
    this.jobs.set(this.jobKey(provider, jobId), record);
    this.prune();
    return {status: 'running' as const, jobId, provider, mode, startedAt, timeoutMs, accepted: true as const};
  }

  async handle(req: JobRequest, provider: Provider, waitSignal?: AbortSignal) {
    const conversationId = req.conversationId?.toLowerCase();
    if (req.action === 'list') {
      const scoped = !!conversationId;
      const items = [...this.jobs.values()]
        .filter(job => job.provider === provider && (!scoped || job.conversationId === conversationId))
        .sort((a, b) => b.startedMs - a.startedMs)
        .map(job => ({
          provider: job.provider,
          mode: job.mode,
          status: job.status,
          startedAt: job.startedAt,
          ...(job.finishedAt ? {finishedAt: job.finishedAt} : {}),
          elapsedMs: job.elapsedMs ?? (Date.now() - job.startedMs),
          ...(job.result?.status ? {resultStatus: job.result.status} : {}),
        }));
      return {
        status: 'ok' as const,
        scopedByConversation: scoped,
        hint: 'Filter by conversationId. Use the original requestKey as jobId to inspect a job.',
        jobs: items
      };
    }

    const job = this.jobs.get(this.jobKey(provider, req.jobId!.toLowerCase()));
    if (!job || job.provider !== provider) return this.recover(provider,req.jobId!,conversationId);
    if (job.conversationId && job.conversationId !== conversationId) {
      return {status: 'job_not_found' as const, jobId: req.jobId!};
    }

    if (req.action === 'status') return this.snapshot(job);

    if (req.action === 'wait' || req.action === 'join') {
      if (job.status === 'running') {
        await waitFor(job.done, req.action === 'join' ? undefined : req.waitMs ?? jobWaitLimit(provider), waitSignal);
      }
      return this.snapshot(job);
    }

    // cancel
    if (job.status === 'running') {
      job.controller.abort();
      await waitFor(job.done, 5000, waitSignal);
    }
    if (job.status === 'done') return this.snapshot(job);
    return {
      status: 'cancelling' as const,
      jobId: job.jobId,
      provider: job.provider,
      mode: job.mode,
      startedAt: job.startedAt,
      elapsedMs: Date.now() - job.startedMs
    };
  }

  abortAll() {
    for (const job of this.jobs.values()) {
      if (job.status === 'running') job.controller.abort();
    }
  }
}
