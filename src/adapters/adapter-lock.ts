function waitForTurn(gate: Promise<void>, deadline: number, signal?: AbortSignal) {
  if (signal?.aborted) return Promise.reject(Error('cancelled'));
  const remaining = deadline - Date.now();
  if (remaining <= 0) return Promise.reject(Error('timed_out'));
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (error) reject(error); else resolve();
    };
    const onAbort = () => finish(Error('cancelled'));
    const timer = setTimeout(() => finish(Error('timed_out')), remaining);
    signal?.addEventListener('abort', onAbort, {once: true});
    gate.then(() => finish(), () => finish());
  });
}

// A cancelled waiter must not let its successor overtake the active call.
export class AdapterLock {
  private gate = Promise.resolve();

  async run<T>(deadline: number, signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
    const prev = this.gate;
    let unlock!: () => void;
    const mine = new Promise<void>(resolve => { unlock = resolve; });
    this.gate = prev.then(() => mine);
    try {
      await waitForTurn(prev, deadline, signal);
      if (signal?.aborted) throw Error('cancelled');
      if (Date.now() >= deadline) throw Error('timed_out');
      return await work();
    } finally {
      unlock();
    }
  }
}
