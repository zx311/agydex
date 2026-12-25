import {randomUUID} from 'node:crypto';

export const TASK_EXTENSION = 'io.modelcontextprotocol/tasks';
export const MODERN_VERSION = '2026-07-28';

export function acceptsTasks(meta: any): boolean {
  const settings = meta?.['io.modelcontextprotocol/clientCapabilities']?.extensions?.[TASK_EXTENSION];
  return meta?.['io.modelcontextprotocol/protocolVersion'] === MODERN_VERSION &&
    !!settings && typeof settings === 'object' && !Array.isArray(settings);
}

type ToolResult = {isError: boolean; content: {type: string; text: string}[]};
type Outcome =
  | {status: 'working'; statusMessage: string; pollIntervalMs: number}
  | {status: 'completed'; result: ToolResult}
  | {status: 'cancelled'}
  | {status: 'failed'; error: {code: number; message: string}};

interface WaitTask {
  taskId: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number;
  outcome: Outcome;
  controller: AbortController;
  timer: NodeJS.Timeout;
}

// SEP-2663 handles represent individual waits, never the underlying job.
// A dropped Codex call (including a deadline) can send tasks/cancel. Its
// controller must be independent from JobManager's execution controller.
export class NativeWaits {
  private readonly tasks = new Map<string, WaitTask>();

  start(timeoutMs: number, wait: (signal: AbortSignal) => Promise<ToolResult>) {
    // Never evict a live promise or a result before its advertised TTL.
    // The caller falls back to the existing bounded wait when full.
    if (this.tasks.size >= 64) return;
    const taskId = randomUUID();
    const createdAt = new Date().toISOString();
    const ttlMs = timeoutMs + 60_000;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      this.tasks.delete(taskId);
      controller.abort();
    }, ttlMs);
    timer.unref();
    const task: WaitTask = {
      taskId, createdAt, lastUpdatedAt: createdAt, ttlMs, controller, timer,
      outcome: {status:'working', statusMessage:'Waiting for delegated work', pollIntervalMs:2000}
    };
    this.tasks.set(taskId, task);
    void wait(controller.signal).then(
      result => this.finish(task, {status:'completed', result}),
      () => this.finish(task, {status:'failed', error:{code:-32603, message:'Local bridge failed'}})
    );
    return {resultType:'task', ...this.snapshot(task)};
  }

  private finish(task: WaitTask, outcome: Outcome) {
    if (task.outcome.status !== 'working' || !this.tasks.has(task.taskId)) return;
    task.outcome = outcome;
    const now = Date.now();
    task.lastUpdatedAt = new Date(now).toISOString();
    // SEP-2663 TTL is measured from creation, even when shortened at completion.
    const grace = outcome.status === 'cancelled' ? 15_000 : 60_000;
    const ttl = Math.max(0, now - Date.parse(task.createdAt)) + grace;
    if (ttl < task.ttlMs) {
      clearTimeout(task.timer);
      task.ttlMs = ttl;
      task.timer = setTimeout(() => this.tasks.delete(task.taskId), grace);
      task.timer.unref();
    }
  }

  private snapshot({taskId, createdAt, lastUpdatedAt, ttlMs, outcome}: WaitTask) {
    return {taskId, createdAt, lastUpdatedAt, ttlMs, ...outcome};
  }

  get(taskId: string) {
    const task = this.tasks.get(taskId);
    return task && this.snapshot(task);
  }

  cancel(taskId: string) {
    const task = this.tasks.get(taskId);
    if (!task) return false;
    if (task.outcome.status === 'working') {
      this.finish(task, {status:'cancelled'});
      task.controller.abort();
    }
    return true;
  }

  close() {
    for (const task of this.tasks.values()) {
      clearTimeout(task.timer);
      task.controller.abort();
    }
    this.tasks.clear();
  }
}
