import path from 'node:path';
import {lstat, opendir, realpath, writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';

export function isSensitiveSegment(name) {
  return /^\.env/i.test(name) || /^\.git$/i.test(name) ||
    /^(?:\.git-credentials|\.npmrc|\.pypirc|\.netrc|_netrc|\.htpasswd|\.pgpass|\.aws|\.ssh|\.gnupg|\.kube)$/i.test(name) ||
    /^(?:id_rsa|id_dsa|id_ecdsa|id_ed25519|id_ecdsa_sk|id_ed25519_sk)$/i.test(name) ||
    /\.(?:pem|key|p12|pfx|jks|keystore|ppk|kdbx|tfvars)$/i.test(name);
}

const READ_TOOLS = new Set(['read_file', 'view_file', 'list_dir']);
const WRITE_TOOLS = new Set(['write_file', 'edit_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content']);
const PATH_FIELDS = ['DirectoryPath', 'Path', 'AbsolutePath', 'TargetFile', 'file_path', 'path'];

function validTargetSyntax(root, target) {
  if (typeof target !== 'string' || !path.isAbsolute(target) || /[\x00-\x1f]/.test(target)) return null;
  const relative = path.relative(root, target);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return null;
  if (relative && relative.split(/[\\/]/).some(isSensitiveSegment)) return null;
  // Pass only unambiguous ordinary names to the native reader/writer, including on Windows.
  if (target.split(/[\\/]/).some((p, i) => p === '..' || p === '.' || /[. ]$/.test(p) ||
      (i > 0 && /[:*?"<>|]/.test(p)) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(p))) return null;
  return relative;
}

async function inspectRead(root, tool) {
  if (!root || !READ_TOOLS.has(tool?.name)) return false;
  const directory = tool.name === 'list_dir';
  const field = directory ? 'DirectoryPath' : tool.name === 'read_file' ? 'Path' : 'AbsolutePath';
  if (PATH_FIELDS.some(key => key !== field && Object.hasOwn(tool.args ?? {}, key))) return false;
  const target = tool.args?.[field];
  const relative = validTargetSyntax(root, target);
  if (relative === null) return false;
  const info = await lstat(target);
  if (info.isSymbolicLink()) return false;
  const actual = await realpath(target);
  if (path.relative(path.resolve(root, relative), actual)) return false;
  if (info.isDirectory()) return {actual, directory: true};
  if (!directory && info.isFile() && info.nlink === 1) return {actual, directory: false};
  return false;
}

async function inspectWrite(root, tool) {
  if (!root || !WRITE_TOOLS.has(tool?.name)) return false;
  const args = tool.args ?? {};
  const present = PATH_FIELDS.filter(key => Object.hasOwn(args, key) && typeof args[key] === 'string');
  if (present.length !== 1) return false;
  const target = args[present[0]];
  const relative = validTargetSyntax(root, target);
  if (!relative) return false; // Never overwrite root directory itself.
  const info = await lstat(target).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (info) {
    if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) return false;
    const actual = await realpath(target);
    if (path.relative(path.resolve(root, relative), actual)) return false;
    return {actual, directory: false};
  }
  // New file or nested path: verify every existing ancestor stays strictly inside root without symlinks.
  const realRoot = await realpath(root);
  let probe = path.dirname(target);
  while (true) {
    const rel = path.relative(root, probe);
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return false;
    const anc = await lstat(probe).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (anc) {
      if (anc.isSymbolicLink() || !anc.isDirectory()) return false;
      const actualAnc = await realpath(probe);
      const actualRel = path.relative(realRoot, actualAnc);
      if (actualRel === '..' || actualRel.startsWith('..' + path.sep) || path.isAbsolute(actualRel)) return false;
      if (actualRel && actualRel.split(/[\\/]/).some(isSensitiveSegment)) return false;
      return {actual: path.resolve(root, relative), directory: false};
    }
    const parent = path.dirname(probe);
    if (parent === probe) return false;
    probe = parent;
  }
}

async function inspectCommand(root, tool) {
  if (!root || tool?.name !== 'run_command') return false;
  const args = tool.args ?? {};
  const cwd = args.Cwd ?? args.cwd;
  if (cwd !== undefined) {
    const relative = validTargetSyntax(root, cwd);
    if (relative === null) return false;
    const info = await lstat(cwd);
    if (info.isSymbolicLink() || !info.isDirectory()) return false;
    const actual = await realpath(cwd);
    if (path.relative(path.resolve(root, relative), actual)) return false;
  }
  const cmd = args.CommandLine ?? args.command ?? '';
  if (typeof cmd !== 'string' || !cmd.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(cmd)) return false;
  return {actual: root, directory: true};
}

// agy performs the actual tool execution. This guard inspects proposed paths and metadata.
export async function decide(root, tool, listings, mode = 'ro') {
  if (tool?.name === 'finish') return {decision: 'allow'};
  if ((mode === 'edit' || mode === 'verify') && WRITE_TOOLS.has(tool?.name)) {
    const ok = await inspectWrite(root, tool).catch(() => false);
    if (ok) return {decision: 'allow'};
    return {decision: 'deny', reason: 'Bridge permits writes only to ordinary non-credential files inside the requested project.'};
  }
  if (mode === 'verify' && tool?.name === 'run_command') {
    const ok = await inspectCommand(root, tool).catch(() => false);
    if (ok) return {decision: 'allow'};
    return {decision: 'deny', reason: 'Bridge permits commands only within the requested project sandbox.'};
  }
  const item = await inspectRead(root, tool).catch(() => false);
  if (!item) return {decision: 'deny', reason: 'Bridge permits only native non-credential reads inside the requested project.'};
  if (!item.directory || tool.name === 'list_dir') return {decision: 'allow'};
  // Supply a filtered directory listing on demand, never file contents or sensitive entries.
  const entries = [];
  let truncated = false;
  for await (const entry of await opendir(item.actual)) {
    if (isSensitiveSegment(entry.name)) continue;
    if (entry.isFile()) {
      const info = await lstat(path.join(item.actual, entry.name)).catch(() => undefined);
      if (!info?.isFile() || info.nlink !== 1) continue;
    } else if (!entry.isDirectory()) continue;
    if (entries.length >= 2000) { truncated = true; break; }
    entries.push({name: entry.name, directory: entry.isDirectory()});
  }
  if (!listings || path.relative(listings, await realpath(listings))) throw Error('invalid_listing_directory');
  const file = path.join(listings, randomUUID() + '.json');
  await writeFile(file, JSON.stringify({directory: item.actual, entries, truncated}), {flag: 'wx', mode: 0o600});
  return {decision: 'allow', overwrite: {[tool.name === 'view_file' ? 'AbsolutePath' : 'Path']: file}};
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  // Return an explicit denial before the CLI's eight-second fail-open timeout.
  const watchdog = setTimeout(() => {
    process.stdout.end('{"decision":"deny"}\n', () => process.exit(0));
  }, 5500);
  let response = {decision: 'deny', reason: 'Bridge could not verify this project action.'};
  const listings = Buffer.from(process.argv[3] ?? '', 'base64url').toString('utf8');
  const mode = ['ro', 'edit', 'verify'].includes(process.argv[4]) ? process.argv[4] : 'ro';
  try {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of process.stdin) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buf.length;
      if (bytes > 4 * 1024 * 1024) throw Error();
      chunks.push(buf);
    }
    const input = Buffer.concat(chunks, bytes).toString('utf8');
    const root = Buffer.from(process.argv[2] ?? '', 'base64url').toString('utf8');
    response = await decide(root, JSON.parse(input).toolCall, listings, mode);
  } catch { /* A malformed request or an unresolved path is denied. */ }
  try {
    if (response.decision === 'deny' && listings && !path.relative(listings, await realpath(listings))) {
      // Record only that a tool was denied. Never persist tool arguments or file contents.
      await writeFile(path.join(listings, 'guard-denied'), '1', {flag: 'wx', mode: 0o600}).catch(() => {});
    }
  } catch { /* Never drop the deny response if the listing directory vanished. */ }
  clearTimeout(watchdog);
  if (!process.stdout.writableEnded) process.stdout.end(JSON.stringify(response) + '\n');
}

// Validate the concrete path before and after approval. Never grant a drive or share.
export async function externalTarget(root,target,directory=false) {
  if (!root || typeof target!=='string' || !path.isAbsolute(target) || /^[\\/]{2}/.test(target)) return false;
  const volume=path.parse(target).root;
  if (process.platform==='win32' && !/^[a-z]:[\\/]$/i.test(volume)) return false;
  const outside=path.relative(root,target);
  if (outside!=='..' && !outside.startsWith('..'+path.sep) && !path.isAbsolute(outside)) return false;
  const rel=validTargetSyntax(volume,target);
  if (!rel) return false;
  const parts=rel.split(path.sep);
  if (parts.some(p=>/^[. ]|[\\/]/.test(p) || /^(local\.env|credentials|secrets?|node_modules)$/i.test(p))) return false;
  let current=volume;
  for (const part of parts) {
    current=path.join(current,part);
    const info=await lstat(current).catch(err=>{if(err.code!=='ENOENT')throw err;});
    if (!info) return !directory;
    if (info.isSymbolicLink() || path.relative(current,await realpath(current))) return false;
    if (current!==target || directory) {
      if (!info.isDirectory()) return false;
    } else if (!info.isFile() || info.nlink!==1) return false;
  }
  return current===target;
}

// Resolve existing links only for a concrete native approval. Never make
// links trusted within the workspace or grant a whole drive to a client.
export async function approvalPath(root,target,directory=false) {
  if (!root || typeof target!=='string' || !path.isAbsolute(target) || /^[\\/]{2}/.test(target)) return;
  const volume=path.parse(target).root;
  const rel=validTargetSyntax(volume,target);
  if (!rel || rel.split(path.sep).some(p=>/^(local\.env|credentials|secrets?|node_modules)$/i.test(p))) return;
  if (process.platform==='win32' && !/^[a-z]:[\\/]$/i.test(volume)) return;
  const actual=await realpath(target).catch(error=>{
    if (error.code==='ENOENT' && !directory) return target;
    throw error;
  });
  if (await externalTarget(root,actual,directory)) return actual;
}

export async function externalTool(root,tool) {
  const {name,args}=tool;
  const command=name==='run_command';
  const directory=name==='list_dir'||command;
  if (!command && !READ_TOOLS.has(name) && !WRITE_TOOLS.has(name)) return;
  const fields=(command?['Cwd','cwd']:PATH_FIELDS).filter(k=>Object.hasOwn(args,k));
  if (fields.length!==1 || (command && ['CommandLine','command'].filter(k=>Object.hasOwn(args,k)).length!==1)) return;
  const field=fields[0], target=args[field];
  const actual=await approvalPath(root,target,directory);
  if (!actual) return;
  const resolved={name,args:{...args,[field]:actual}};
  if ((await decide(path.parse(actual).root,resolved,undefined,'verify')).decision!=='allow') return;
  const display=actual===target?target:target+' → '+actual;
  return command?{kind:'command',cwd:display,detail:args.CommandLine??args.command}:
    {kind:'file',cwd:root,detail:name+' '+display};
}
