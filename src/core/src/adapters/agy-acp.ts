import {transcriptMeter} from './agy-usage.ts';
import {approve,emit,turnProgress} from '../policy.ts';
import {acpOptions, supportsNoServer} from '../cli-capabilities.ts';
import {AdapterLock} from './adapter-lock.ts';
import path from 'node:path';
import os from 'node:os';
import {readFileSync} from 'node:fs';
import {spawn, type ChildProcessWithoutNullStreams} from 'node:child_process';
import {StringDecoder} from 'node:string_decoder';
import {childEnv, failure, run, terminateTree} from '../runner.ts';
import {decide,externalTool} from './agy-guard.mjs';
import {agyModeFor} from './agy.ts';
import type {BridgeAdapter, BridgeRequest, ExecRequest} from './types.ts';

const coreVersion = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
const cancelledPermission = {outcome: {outcome: 'cancelled'}};
const byteLimit = 8 * 1024 * 1024;
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

export class UnsupportedAcpConfig extends Error {
  constructor() { super('agy_acp_config_unsupported'); }
}

export function combinedAgyEffort(model?: string) {
  return model?.match(/-(none|minimal|low|medium|high|xhigh|max)$/)?.[1];
}

export function acpSettings(request: BridgeRequest | undefined) {
  const mode = agyModeFor(request?.mode ?? 'ask');
  const ask: string[] = [];
  const interactive=!!(request as ExecRequest)?.native?.onApproval && mode!=='ro' && !!request?.projectDir;
  const deny = ['mcp(*)','execute_url(*)'];
  (interactive && (request as ExecRequest).native?.networkApproval?ask:deny).push('read_url(*)');
  (request?.projectDir ? ask : deny).push('read_file(*)');
  (request?.projectDir && mode !== 'ro' ? ask : deny).push('write_file(*)');
  (request?.projectDir && (interactive || mode === 'verify') ? ask : deny).push('command(*)');
  // Keep the CLI workspace boundary. Only review specific requests received over ACP.
  return JSON.stringify({useG1Credits:false, allowNonWorkspaceAccess:false, toolPermission:'request-review',
    permissions:{allow:[], ask, deny}});
}

function acpSessionMode(mode: ExecRequest['mode']): 'plan' | 'accept-edits' | 'default' {
  return mode === 'plan' ? 'plan' : mode === 'implement' ? 'accept-edits' : 'default';
}

function parseAcpOutcome(raw: string) {
  const trimmed = raw.trim();
  if (!trimmed) return {status: 'empty_response', answer: ''};
  const source = trimmed.replace(/^\s*```(?:json)?\s*$/gim, '').trim();
  if (source.startsWith('{') && source.endsWith('}')) {
    try {
      const body = JSON.parse(source);
      if (['completed', 'partial', 'blocked'].includes(body?.taskStatus) && typeof body.answer === 'string' &&
          Array.isArray(body.testsRun) && body.testsRun.every(item => typeof item === 'string') &&
          Array.isArray(body.untested) && body.untested.every(item => typeof item === 'string')) {
        const status = body.taskStatus === 'completed' ? 'ok' : body.taskStatus;
        return {
          status: status === 'ok' && !body.answer.trim() ? 'empty_response' : status,
          answer: body.answer,
          testsRun: body.testsRun,
          untested: body.untested
        };
      }
    } catch { /* Fall back to plain assistant text below. */ }
  }
  return {status: 'ok', answer: trimmed, testsRun: [], untested: []};
}

function selectPermissionOption(options: any[], allow: boolean): string | undefined {
  if (!Array.isArray(options)) return undefined;
  // IDs are opaque. Never select a persistent grant or guess by position.
  const kind = allow ? 'allow_once' : 'reject_once';
  const hit = options.find(opt => opt?.kind === kind && typeof opt.optionId === 'string' && opt.optionId);
  if (hit && options.filter(opt => opt?.optionId === hit.optionId).length === 1) return hit.optionId;
  return undefined;
}

// ACP may use a display title instead of a tool identifier. Never parse a
// filename from that title. Only accept an unambiguous structured read.
function structuredRead(call:any) {
  const raw=call?.rawInput;
  if (call?.kind!=='read' || call.name!=null && call.name!=='read_file' ||
      typeof raw?.Path!=='string' || !path.isAbsolute(raw.Path) ||
      !Object.keys(raw).every(k=>['Path','StartLine','EndLine'].includes(k))) return;
  return raw.Path;
}

function normalizeAcpToolCall(params:any,reads:Map<string,string>) {
  const call = params?.toolCall ?? params;
  if (!call || typeof call !== 'object') return undefined;
  const prior=reads.get(call.toolCallId);
  if (prior && (call.kind && call.kind!=='read' || call.name && call.name!=='read_file')) return;
  if (call.kind==='read' && (call.args || call.arguments) && call.rawInput) return;
  const direct=structuredRead(call);
  if (direct && prior && direct!==prior) return;
  if (prior && call.rawInput?.Path && call.rawInput.Path!==prior) return;
  const source=direct ?? (prior && (call.kind==='read'||call.name==='read_file'||call.title==='read_file') &&
    !call.args && !call.arguments && !Object.keys(call.rawInput??{}).length ? prior : undefined);
  if (source) {
    if (call.locations?.length && (!Array.isArray(call.locations) ||
        call.locations.some(loc=>loc?.path!==source))) return;
    return {name:'read_file',args:{Path:source},displayOnly:!call.name&&call.title!=='read_file'};
  }
  const name = call.name ?? call.title ?? call.kind;
  const rawInput = call.rawInput ?? call.args ?? call.arguments ?? {};
  return {name: typeof name === 'string' ? name : '', args: rawInput && typeof rawInput === 'object' ? rawInput : {}};
}

export class AcpTransport {
  child: ChildProcessWithoutNullStreams;
  private pending = new Map<number, {resolve: (value: any) => void; reject: (error: Error) => void}>();
  private serial = 0;
  private buffer = '';
  private bytes = 0;
  private decoder = new StringDecoder('utf8');
  private closing?: Promise<void>;
  private exited: Promise<void>;
  private idle?: NodeJS.Timeout;
  dead = false;
  onUpdate?: (params: any) => void;
  onPermission?: (params: any) => Promise<any>;
  onFailure?: (error: Error) => void;

  constructor(exe: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
    this.child = spawn(exe, args, {cwd, env, windowsHide: true, shell: false, detached: process.platform !== 'win32', stdio: 'pipe'});
    this.exited = new Promise(resolve => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      this.child.once('close', finish);
      this.child.once('error', finish);
    });
    const fail = () => this.invalidate(Error('agy_acp_disconnected'));
    this.child.once('error', fail);
    this.child.once('close', fail);
    this.child.stdin.on('error', fail);
    this.child.stderr.on('data', chunk => this.count(chunk.length));
    this.child.stdout.on('data', (chunk: Buffer) => {
      if (!this.count(chunk.length)) return;
      this.buffer += this.decoder.write(chunk);
      let index;
      while ((index = this.buffer.indexOf('\n')) >= 0 && !this.dead) {
        const line = this.buffer.slice(0, index).trim();
        this.buffer = this.buffer.slice(index + 1);
        if (!line) continue;
        try { this.receive(JSON.parse(line)); }
        catch { this.invalidate(Error('agy_acp_protocol_error')); }
      }
    });
  }

  private count(n: number) {
    this.bytes += n;
    if (this.bytes > byteLimit) this.invalidate(Error('output_limit'));
    return !this.dead;
  }

  private receive(message: any) {
    if (typeof message.method === 'string') {
      if (message.id !== undefined) {
        if (message.method === 'session/request_permission' && this.onPermission) {
          void this.onPermission(message.params)
            .then(result => { if (!this.dead) this.send({jsonrpc: '2.0', id: message.id, result}); })
            .catch(() => { if (!this.dead) this.send({jsonrpc: '2.0', id: message.id, result: cancelledPermission}); });
          return;
        }
        // Fail closed for all other server-initiated requests (fs/terminal/unknown).
        this.send({jsonrpc: '2.0', id: message.id, error: {code: -32601, message: 'Method unavailable'}});
        return;
      }
      if (message.method === 'session/update') this.onUpdate?.(message.params);
      return;
    }
    const item = this.pending.get(message.id);
    if (!item) return;
    this.pending.delete(message.id);
    if (message.error) item.reject(Object.assign(Error(message.error.message || 'agy_acp_rpc_error'), {code: message.error.code}));
    else if (Object.hasOwn(message, 'result')) item.resolve(message.result);
    else item.reject(Error('agy_acp_protocol_error'));
  }

  private send(message: any) {
    if (this.dead) throw Error('agy_acp_disconnected');
    this.child.stdin.write(JSON.stringify(message) + '\n');
  }

  notify(method: string, params?: unknown) { this.send({jsonrpc: '2.0', method, params}); }
  request(method: string, params: unknown): Promise<any> {
    return new Promise((resolve, reject) => {
      const id = ++this.serial;
      this.pending.set(id, {resolve, reject});
      try { this.send({jsonrpc: '2.0', id, method, params}); }
      catch (error) { this.pending.delete(id); reject(error); }
    });
  }

  private invalidate(error: Error, graceMs = 0) {
    if (this.dead) return;
    this.dead = true;
    clearTimeout(this.idle);
    for (const item of this.pending.values()) item.reject(error);
    this.pending.clear();
    this.onFailure?.(error);
    void this.close(graceMs).catch(() => {});
  }

  async bounded<T>(deadline: number, signal: AbortSignal | undefined, work: (clearDeadline:()=>void) => Promise<T>, interrupt?: () => void): Promise<T> {
    clearTimeout(this.idle);
    this.bytes = 0;
    if (signal?.aborted || Date.now() >= deadline) {
      await this.close();
      throw Error(signal?.aborted ? 'cancelled' : 'timed_out');
    }
    let timer: NodeJS.Timeout;
    let closeGraceMs = 0;
    const stop = (reason: string) => {
      try {
        if (interrupt && !this.dead && this.child.stdin.writable) {
          closeGraceMs = 200;
          interrupt();
        }
      } finally {
        this.invalidate(Error(reason), closeGraceMs);
      }
    };
    const cancel = () => stop('cancelled');
    const failurePromise = new Promise<never>((_, reject) => { this.onFailure = reject; });
    try {
      timer = setTimeout(() => stop('timed_out'), Math.max(1, deadline - Date.now()));
      signal?.addEventListener('abort', cancel, {once: true});
      return await Promise.race([failurePromise, work(()=>clearTimeout(timer))]);
    } catch (error) {
      await this.close(closeGraceMs);
      throw error;
    } finally {
      clearTimeout(timer!);
      signal?.removeEventListener('abort', cancel);
      this.onFailure = undefined;
      this.onUpdate = undefined;
      this.onPermission = undefined;
    }
  }

  release(idleMs: number) {
    clearTimeout(this.idle);
    if (!this.dead) this.idle = setTimeout(() => { void this.close().catch(() => {}); }, idleMs).unref();
  }

  close(graceMs = 0): Promise<void> {
    if (!this.closing) {
      this.dead = true;
      clearTimeout(this.idle);
      const reason = Error('agy_acp_disconnected');
      for (const item of this.pending.values()) item.reject(reason);
      this.pending.clear();
      this.onFailure?.(reason);
      this.closing = (async () => {
        if (graceMs > 0 && this.child.exitCode === null && this.child.signalCode === null) {
          await Promise.race([this.exited, new Promise<void>(resolve => setTimeout(resolve, graceMs))]);
        }
        try {
          await terminateTree(this.child);
        } catch {
          try { this.child.kill(); } catch {}
          throw Error('cleanup_failed');
        } finally {
          try { this.child.stdin.destroy(); } catch {}
          try { this.child.stdout.destroy(); } catch {}
          try { this.child.stderr.destroy(); } catch {}
        }
        await Promise.race([this.exited, new Promise<void>(resolve => setTimeout(resolve, 1500))]);
      })();
    }
    return this.closing;
  }
}

export class AgyAcpAdapter implements BridgeAdapter {
  readonly name = 'agy-acp' as const;
  private exe: string;
  private idleMs: number;
  private helper: typeof run;
  private connect: (exe: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) => AcpTransport;
  private client?: AcpTransport;
  private settings?: string;
  private loaded?: {client:AcpTransport; id:string; workspace:string; mode:string; turns:number};
  private probed = false;
  private supportsLoad = false;
  private supportsNoServer = false;
  private readonly lock = new AdapterLock();

  constructor(exe: string, options: {
    idleMs?: number;
    probe?: typeof run;
    connect?: AgyAcpAdapter['connect'];
  } = {}) {
    this.exe = exe;
    this.idleMs = options.idleMs ?? 60000;
    this.helper = options.probe ?? run;
    this.connect = options.connect ?? ((...args) => new AcpTransport(...args));
  }

  isDead() { return !this.client || this.client.dead; }

  prepare(cwd: string, deadline: number, signal?: AbortSignal, request?: BridgeRequest) {
    return this.lock.run(deadline, signal, () => this.prepareLocked(cwd, deadline, signal, request));
  }

  private async prepareLocked(_cwd: string, deadline: number, signal?: AbortSignal, request?: BridgeRequest) {
    const env = {...childEnv('codex>antigravity'), AGY_CLI_DISABLE_AUTO_UPDATE: 'true'};
    const settings = acpSettings(request);
    if (!this.probed) {
      const root = await this.helper(this.exe, ['--help'], '', path.dirname(this.exe), env, Math.min(8000, deadline - Date.now()), signal);
      if (root.reason) throw Error(root.reason);
      const rootText = root.stdout + '\n' + root.stderr;
      if (root.exitCode || !/--settings\b/.test(rootText)) throw Error('agy_acp_unavailable');
      this.supportsNoServer = supportsNoServer(rootText);
      const help = await this.helper(this.exe, ['--settings', settings, ...(this.supportsNoServer ? ['--no-server'] : []), 'acp', '--help'], '', path.dirname(this.exe), env, Math.min(8000, deadline - Date.now()), signal);
      if (help.reason) throw Error(help.reason);
      const text = help.stdout + '\n' + help.stderr;
      const flags = acpOptions(text);
      if (help.exitCode || !flags.acpStdio || !flags.acpSandbox || !flags.acpNoDefaultCustomizations) throw Error('agy_acp_unavailable');
      this.probed = true;
    }
    if (this.settings !== settings) await this.client?.close();
    const fresh = !this.client || this.client.dead;
    if (fresh) {
      this.settings = settings;
      const args = ['--settings', settings, ...(this.supportsNoServer ? ['--no-server'] : []), 'acp', '--stdio', '--sandbox', '--include-default-customizations=false'];
      this.client = this.connect(this.exe, args, os.tmpdir(), env);
    }
    const client = this.client!;
    await client.bounded(Math.min(deadline, Date.now() + 10000), signal, async () => {
      if (fresh) {
        const hello = await client.request('initialize', {
          protocolVersion: 1,
          clientCapabilities: {fs: {readTextFile: false, writeTextFile: false}, terminal: false},
          clientInfo: {name: 'agydex-core', version: coreVersion}
        });
        if (typeof hello?.agentInfo?.name !== 'string') throw Error('agy_acp_unavailable');
        this.supportsLoad = !!(hello?.agentCapabilities?.loadSession || hello?.agentCapabilities?.sessionCapabilities?.load);
      }
    });
    client.release(this.idleMs);
  }

  execute(request: ExecRequest, workspace: string, prompt: string, deadline: number, signal?: AbortSignal, onDispatch?: () => void, onSession?: (sessionId: string) => void) {
    return this.lock.run(deadline, signal, async () => {
      if (agyModeFor(request.mode) !== 'ro' && request.allowWrite !== true) throw Error('write_consent_required');
      // Direct users can interleave prepare(A), prepare(B), execute(A).
      // Restore A's exact policy under the same lock as its prompt.
      if (this.settings !== acpSettings(request) && this.probed) {
        await this.prepareLocked(workspace, deadline, signal, request);
      }
      return this.executeLocked(request, workspace, prompt, deadline, signal, onDispatch, onSession);
    });
  }

  private async executeLocked(request: ExecRequest, workspace: string, prompt: string, deadline: number, signal?: AbortSignal, onDispatch?: () => void, onSession?: (sessionId: string) => void) {
    const client = this.client;
    if (!client || client.dead) throw Error('agy_acp_disconnected');
    const root = request.projectDir ? workspace : '';
    if (this.settings !== acpSettings(request)) throw Error('agy_policy_unconfirmed');
    const native=request.native;
    const lifecycle=new AbortController();
    const stop=signal?AbortSignal.any([signal,lifecycle.signal]):lifecycle.signal;
    const interactive=!!native?.onApproval && agyModeFor(request.mode)!=='ro';
    const guardMode = interactive?'verify':agyModeFor(request.mode);
    const modeId = interactive?'default':acpSessionMode(request.mode);
    let sessionId: string | undefined = request.sessionId;
    let submitted = false;
    let guardDenied = false;
    let text = '';
    let latestUsage: {used?: number; size?: number} | undefined;
    const interrupt = () => {
      if (!sessionId || client.dead) return;
      try { client.notify('session/cancel', {sessionId}); } catch {}
    };

    try {
      return await client.bounded(deadline, signal, async clearDeadline => {
        let advertised=false;
        if(native?.compact)client.onUpdate=p=>{
          if(p?.sessionId===sessionId&&p.update?.sessionUpdate==='available_commands_update')
            advertised=p.update.availableCommands?.some(c=>c.name==='compact')===true;
        };
        const prior=this.loaded;
        this.loaded=undefined;
        const reuse=!native?.compact && prior?.client===client && prior.id===request.sessionId &&
          prior.workspace===workspace && prior.mode===modeId && prior.turns===request.priorTurns;
        if (request.sessionId && !reuse) {
          if (!this.supportsLoad) throw Error('agy_acp_resume_unsupported');
          const loaded = await client.request('session/load', {sessionId: request.sessionId, cwd: workspace, mcpServers: []});
          const resolvedId = loaded?.sessionId ?? request.sessionId;
          if (!uuid.test(resolvedId) || resolvedId !== request.sessionId) throw Error('session_mismatch');
          sessionId = resolvedId;
        } else if (!request.sessionId) {
          const created = await client.request('session/new', {cwd: workspace, mcpServers: []});
          sessionId = created?.sessionId;
          if (!sessionId || !uuid.test(sessionId)) throw Error('agy_acp_protocol_error');
        }
        const setOption = async (configId: string, value: string) => {
          const rejected = () => Error('agy_' + configId + '_rejected');
          const result = await client.request('session/set_config_option', {sessionId, configId, value})
            .catch(error => {
              if (client.dead || signal?.aborted) throw error;
              if (error.code === -32601) throw new UnsupportedAcpConfig();
              throw rejected();
            });
          const options = result?.configOptions;
          if (options === undefined) return; // Older servers acknowledge with an empty object.
          if (!Array.isArray(options)) throw rejected();
          const current = (id: string) => options.find(item => item?.id === id)?.currentValue;
          const actual = current(configId);
          if (request.effort && (configId === 'model' || (configId === 'mode' && !request.model))) {
            const levels = options.find(item => item?.id === 'thought_level')?.options;
            if (Array.isArray(levels) && levels.every(level => typeof level?.value === 'string') &&
                !levels.some(level => level.value === request.effort)) throw Error('agy_thought_level_rejected');
          }
          if (actual === value || (actual === undefined && configId !== 'thought_level')) return;
          const suffix = configId === 'model' && combinedAgyEffort(value);
          if (suffix && actual === value.slice(0, -suffix.length - 1) && current('thought_level') === suffix) return;
          throw rejected();
        };
        await setOption('mode', modeId);
        if (request.model) await setOption('model', request.model);
        if (request.effort) await setOption('thought_level', request.effort);
        onSession?.(sessionId);

        const reads=new Map<string,string>();
        client.onPermission = async params => {
          if (params?.sessionId !== sessionId) {
            guardDenied = true;
            return cancelledPermission;
          }
          const toolCall = normalizeAcpToolCall(params,reads);
          const verdict = await decide(root, toolCall, undefined, guardMode).catch(() => ({decision: 'deny'}));
          // A display-only read is eligible for explicit review, never automatic approval.
          let allow = verdict.decision === 'allow' && !toolCall?.displayOnly;
          if (interactive && toolCall) {
            const args=toolCall.args;
            if (allow && toolCall.name==='run_command')
              allow=await approve(native,{kind:'command',detail:args.CommandLine??args.command,cwd:args.Cwd??args.cwd??root},stop);
            if (!allow && native?.externalApproval) {
              const check=async()=>{
                if (toolCall.displayOnly && (await decide(root,toolCall,undefined,guardMode)).decision==='allow')
                  return {kind:'file',cwd:root,detail:'read_file '+args.Path};
                return externalTool(root,toolCall);
              };
              const action=await check().catch(()=>undefined);
              if (action && await approve(native,action,stop))
                allow=JSON.stringify(await check().catch(()=>undefined))===JSON.stringify(action);
            }
            if (native?.networkApproval && toolCall.name==='read_url' && typeof args.Url==='string')
              allow=await approve(native,{kind:'network',detail:args.Url,cwd:root},stop);
            if (request.mode==='verify' && !['read_file','view_file','list_dir','run_command','finish'].includes(toolCall.name)) allow=false;
          }
          if (stop.aborted || client.dead) return cancelledPermission;
          const optionId = selectPermissionOption(params?.options, allow);
          if (!allow || !optionId) guardDenied = true;
          return optionId
            ? {outcome: {outcome: 'selected', optionId}}
            : cancelledPermission;
        };

        if(native?.compact){
          const meter=transcriptMeter(sessionId!);
          for(let i=0;i<20&&!advertised&&!stop.aborted;i++)await new Promise(r=>setTimeout(r,50));
          if(!advertised||!meter||stop.aborted||client.dead)throw Error('compact_unavailable');
          client.onPermission=async()=>cancelledPermission;
          submitted=true;
          onDispatch?.();
          const result=await client.request('session/prompt',{sessionId,prompt:[{type:'text',text:'/compact'}]});
          if(result?.stopReason==='end_turn'){
            for(const wait of [0,80,250,500]){
              if(wait)await new Promise(r=>setTimeout(r,wait));
              if(meter([],undefined,true)===true)return {status:'ok',sessionId,commands:[]};
            }
          }
          return {status:'compact_unconfirmed',sessionId,commands:[]};
        }
        const progress=turnProgress(native);
        let received=false;
        client.onUpdate = params => {
          if (params?.sessionId && params.sessionId !== sessionId) return;
          const upd = params?.update;
          if (!upd) return;
          if(submitted&&!received&&params.sessionId===sessionId&&
              ['agent_message_chunk','agent_thought_chunk','tool_call'].includes(upd.sessionUpdate)){
            received=true;
            emit(native,'accepted',sessionId!);
          }
          if(upd.sessionUpdate==='agent_thought_chunk')progress.model('thinking');
          if(upd.sessionUpdate==='tool_call'||upd.sessionUpdate==='tool_call_update'){
            if (params.sessionId===sessionId && typeof upd.toolCallId==='string' && upd.toolCallId) {
              const target=structuredRead(upd);
              if (upd.sessionUpdate==='tool_call' || upd.rawInput || upd.kind && upd.kind!=='read') reads.delete(upd.toolCallId);
              if (target) reads.set(upd.toolCallId,target);
              if (['completed','failed','cancelled'].includes(upd.status)) reads.delete(upd.toolCallId);
            }
            const ended=upd.status==='completed'||upd.status==='failed'||upd.status==='cancelled';
            if(ended||upd.sessionUpdate==='tool_call'||upd.status==='in_progress')
              progress.tool(upd.toolCallId,upd.kind,ended);
          }
          if (upd.sessionUpdate === 'agent_message_chunk' && typeof upd.content?.text === 'string') {
            progress.model('writing');
            text += upd.content.text;
            emit(native,'text',upd.content.text);
          } else if (upd.sessionUpdate==='tool_call') {
            emit(native,'tool',String(upd.kind??'tool'));
          } else if (upd.sessionUpdate === 'usage_update' && typeof upd.used === 'number') {
            latestUsage = {used: upd.used, size: typeof upd.size === 'number' ? upd.size : undefined};
          }
        };

        const fullPrompt = native?.text ? (root?'Workspace: '+JSON.stringify(root)+'\n':'')+prompt : request.sessionId ? prompt : [
          root ? 'Authorized project root (absolute path): ' + JSON.stringify(root) + '.' : 'This request has no project directory. Answer using the conversation only.',
          prompt,
          'Return one JSON object with taskStatus (completed, partial or blocked), answer, testsRun and untested.'
        ].join('\n\n');

        let deniedReads=false;
        const meter=native?.agyTranscriptUsage ? transcriptMeter(sessionId!,undefined,onlyReads=>{
          guardDenied=true;
          deniedReads=onlyReads;
        }) : undefined;
        const prompts:string[]=[];
        submitted = true;
        onDispatch?.();
        // agy completes the previous RPC on steering. The newest prompt
        // owns the final stop, while updates still belong to this session.
        const promptSession=(text:string)=>{
          if(meter)prompts.push(text);
          return client.request('session/prompt',{sessionId,prompt:[{type:'text',text}]});
        };
        let pending=promptSession(fullPrompt);
        if(native?.waitForCompletion===true)clearDeadline();
        // Do not issue two steering prompts during the same ACP handoff.
        let handoff=Promise.resolve(true);
        native?.registerSteering?.(async text=>{
          const sent=handoff.then(open=>{
            if(!open||stop.aborted)throw Error('cancelled');
            const prior=pending;
            pending=promptSession(text);
            return {prior,next:pending};
          });
          handoff=sent.then(({prior})=>prior).then(r=>r?.stopReason==='end_turn',()=>false);
          const {next}=await sent;
          return (await next)?.stopReason==='end_turn';
        },stop);
        let res;
        for(;;){
          const current=pending;
          res=await current;
          if(current===pending||res?.stopReason==='cancelled')break;
        }
        if (res?.stopReason === 'cancelled') return {status: 'cancelled', sessionId, commands: []};
        if(res?.stopReason==='end_turn' && request.priorTurns!==undefined)
          this.loaded={client,id:sessionId!,workspace,mode:modeId,turns:request.priorTurns+1};
        let last=meter?.(prompts,latestUsage?.used);
        if(!last && meter && latestUsage?.used && res?.stopReason==='end_turn' &&
           (native?.waitForCompletion || deadline-Date.now()>150)){
          // Retry the local read only, never the RPC.
          await new Promise(resolve=>setTimeout(resolve,75));
          if(!stop.aborted)last=meter(prompts,latestUsage.used);
        }
        const raw=text || (typeof res?.text==='string'?res.text:'');
        const parsed = native?.text ? {status:raw.trim()?'ok':'empty_response',answer:raw.trim()} : parseAcpOutcome(raw);
        const status = guardDenied && parsed.status === 'ok' ? 'partial' :
          native?.text && guardDenied && parsed.status==='empty_response' ?
            native.denial??'permission_denied' : parsed.status;
        const acpContext = latestUsage?.used !== undefined && Number.isSafeInteger(latestUsage.used) && latestUsage.used >= 0
          ? {used: latestUsage.used, ...(Number.isSafeInteger(latestUsage.size) && latestUsage.size! > 0 ? {size: latestUsage.size} : {})}
          : undefined;
        return {
          ...parsed,
          status,
          sessionId,
          commands: [],
          ...(guardDenied ? {guardDenied: true} : {}),
          ...(deniedReads ? {deniedReads:true} : {}),
          ...(latestUsage?.used !== undefined ? {tokenUsage: {total: {totalTokens: latestUsage.used}, ...(acpContext ? {context: acpContext} : {}), ...(last?{last}:{})}} : {})
        };
      }, interrupt);
    } catch (error) {
      if (submitted && sessionId && (error.message==='timed_out'||(native?.waitForCompletion===true&&error.message==='cancelled'))) {
        const acpContext = latestUsage?.used !== undefined && Number.isSafeInteger(latestUsage.used) && latestUsage.used >= 0
          ? {used: latestUsage.used, ...(Number.isSafeInteger(latestUsage.size) && latestUsage.size! > 0 ? {size: latestUsage.size} : {})}
          : undefined;
        return {
          status:error.message,sessionId,commands:[],
          ...(latestUsage?.used!==undefined?{tokenUsage:{total:{totalTokens:latestUsage.used},...(acpContext?{context:acpContext}:{})}}:{})
        };
      }
      if (error.message && !/^[a-z_]+$/.test(error.message)) throw Error(failure(error.message));
      throw error;
    } finally {
      lifecycle.abort();
      client.release(this.idleMs);
    }
  }

  async close() { await this.client?.close(); }
}
