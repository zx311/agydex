import os from 'node:os';
import path from 'node:path';
import {realpathSync, constants} from 'node:fs';
import * as fs from 'node:fs/promises';

export const resolvedNodeExe = () => realpathSync.native(process.execPath);

export function stateDir() {
  if (process.platform === 'win32')
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(),'AppData','Local'), 'AgyDexCore');
  const state = process.env.XDG_STATE_HOME;
  return path.join(state && path.isAbsolute(state) ? state : path.join(os.homedir(),'.local','state'), 'agydex-core');
}

export async function linuxExecutable(name: 'codex'|'agy', explicit?: string) {
  const candidates = explicit ? [explicit] : [
    ...(process.env.PATH || '').split(':').filter(dir => path.isAbsolute(dir)).map(dir => path.join(dir,name)),
    path.join(os.homedir(),'.local','bin',name),
    path.join(os.homedir(),'.gemini','bin',name)
  ];
  for (const file of candidates) {
    if (!path.isAbsolute(file) || path.basename(file) !== name) continue;
    try {
      const real = await fs.realpath(file);
      // npm installs codex as a symlink to the official JS entry point.
      if (path.basename(real) !== name &&
          !(name === 'codex' && real.endsWith('/@openai/codex/bin/codex.js'))) continue;
      if (!(await fs.stat(real)).isFile()) continue;
      await fs.access(real,constants.X_OK);
      return real;
    } catch (error) {
      if (!['ENOENT','ENOTDIR','EACCES','ELOOP'].includes(error.code)) throw error;
    }
  }
  throw Error(name === 'agy' ? 'agy_exe_required' : 'official_exe_required');
}
