import os from 'node:os';
import path from 'node:path';
import * as fs from 'node:fs/promises';

// Only the child gets these mounts. Never open, clone or redirect auth files.
// The shell program is constant. Paths and CLI arguments are positional parameters.
const launch = `set -eu
if [ "$1" = yes ]; then
  test -f "$CODEX_HOME/config.toml" && test ! -L "$CODEX_HOME/config.toml" || exit 125
  blank=$(/usr/bin/mktemp /tmp/agydex-config.XXXXXXXX)
  trap '/usr/bin/rm -f -- "$blank"' EXIT
  /usr/bin/mount -n --bind "$blank" "$CODEX_HOME/config.toml"
  /usr/bin/mount -n -o remount,bind,ro "$CODEX_HOME/config.toml"
  /usr/bin/rm -f -- "$blank"
  trap - EXIT
  test ! -s "$CODEX_HOME/config.toml" || exit 125
fi
if [ "$2" = yes ]; then
  test -d "$CODEX_HOME/rules" && test ! -L "$CODEX_HOME/rules" || exit 125
  /usr/bin/mount -n -t tmpfs -o nodev,nosuid,noexec,ro,size=4096 tmpfs "$CODEX_HOME/rules"
fi
shift 2
exec /usr/bin/setpriv --no-new-privs --inh-caps=-all --ambient-caps=-all --bounding-set=-all "$@"`;

export interface HomeMask {config:boolean; rules:boolean}

export async function homeMask(home:string, flags:{ignoreConfig:boolean;ignoreRules:boolean}):Promise<HomeMask> {
  const off = {config:false,rules:false};
  if (process.platform !== 'linux' || process.getuid?.() === 0 ||
      home !== path.join(os.homedir(),'.codex')) return off;
  const entry = (file:string) => fs.lstat(file).catch(err => {
    if (err.code !== 'ENOENT') throw err;
  });
  if (!(await entry(home))?.isDirectory()) return off;
  return {
    config: !flags.ignoreConfig && !!(await entry(path.join(home,'config.toml')))?.isFile(),
    rules: !flags.ignoreRules && !!(await entry(path.join(home,'rules')))?.isDirectory()
  };
}

export function isolatedCommand(mask:HomeMask, exe:string, args:string[]):[string,string[]] {
  if (!mask.config && !mask.rules) return [exe,args];
  return ['/usr/bin/unshare',['--user','--map-current-user','--mount','--propagation','private',
    '--keep-caps','/bin/sh','-ec',launch,'agydex-core',mask.config?'yes':'no',mask.rules?'yes':'no',exe,...args]];
}
