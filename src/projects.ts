import path from 'node:path';
import os from 'node:os';
export * from './core/src/projects.ts';
export const scratchParent = () => path.join(os.homedir(), 'Documents', 'AgyDex', 'workspaces');
