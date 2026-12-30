import path from 'node:path';
import os from 'node:os';
export * from './core/src/state.ts';
export const stateDir = () => path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'AgyDex');
