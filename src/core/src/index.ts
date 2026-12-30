import path from 'node:path';
import * as fs from 'node:fs/promises';
import {nativeTranscript} from './clients.mjs';
import {delegate, recoverBinding, session, MAX_DELEGATION_INPUT_CHARS} from './bridge.ts';
import {validateConfigObject, type Config} from './config.ts';
import {stateDir} from './platform.ts';
import {createPool} from './adapters/select.ts';
import type {BridgeRequest, Provider, Scope} from './adapters/types.ts';

export type {BridgeRequest, Provider, Scope, Config};
export {validate, validateAgy, MAX_DELEGATION_INPUT_CHARS, MAX_DELEGATION_PATHS} from './bridge.ts';

import type {NativePolicy,TurnOptions,Steering} from './policy.ts';
export type {NativePolicy,TurnOptions,Approval} from './policy.ts';

export interface CoreOptions {
  native?: NativePolicy;
  waitForLock?: boolean;
  state?: string;
  config?: Config;
  allowWrite?: boolean;
}
export interface SessionRequest {
  action: 'list' | 'status' | 'reset' | 'set_overrides';
  conversationId?: string;
  projectDir?: string;
  scope?: Scope | 'all';
  model?: string | null;
  effort?: string | null;
}

export async function createCore(options: CoreOptions = {}) {
  if (!['linux','win32'].includes(process.platform)) throw Error('unsupported_platform');
  const config = Object.freeze({...validateConfigObject(options.config ?? {})});
  const native=options.native && Object.freeze({...options.native});
  if (native && (![undefined,4000,8000].includes(native.inputLimit) || typeof native.instructions!=='function' || ![undefined,'text','outcome'].includes(native.output) ||
      (native.approvalTimeoutMs!==undefined && (!Number.isSafeInteger(native.approvalTimeoutMs) || native.approvalTimeoutMs<1 || native.approvalTimeoutMs>300000)) ||
      config.adapter==='exec' || config.agyAdapter==='print')) throw Error('invalid_native_policy');
  const canWrite = options.allowWrite === true;
  const root = options.state ?? stateDir();
  if (!path.isAbsolute(root)) throw Error('absolute_state_required');
  await fs.mkdir(root,{recursive:true,mode:0o700});
  const stat = await fs.lstat(root);
  if (!stat.isDirectory() || (process.platform === 'linux' &&
      (stat.uid !== process.getuid!() || (stat.mode & 0o077) !== 0))) throw Error('unsafe_state_directory');
  const state = await fs.realpath(root);
  const pool = createPool();
  const runtime = {state,config,pool,waitForLock:options.waitForLock===true,scratch:path.join(state,'workspaces')};
  const live=new Map<string,{provider:Provider;send:Steering;signal:AbortSignal}>();
  const shutdown = new AbortController();
  const active = new Set<Promise<unknown>>();
  let closing: Promise<void> | undefined;

  async function task<T>(provider: Provider, start: () => Promise<T>) {
    if (closing) throw Error('core_closed');
    if (provider !== 'agy' && provider !== 'codex') throw Error('invalid_provider');
    const work = start();
    active.add(work);
    try { return await work; } finally { active.delete(work); }
  }

  return {
    // Only the trusted host knows the run ID. No adapter, sandbox or session changes.
    async steer(provider:Provider,runId:string,input:string):Promise<'accepted'|'unavailable'|'unknown'> {
      const turn=live.get(runId);
      if(!turn||turn.provider!==provider||turn.signal.aborted||shutdown.signal.aborted)return 'unavailable';
      if(typeof input!=='string'||!input.trim()||input.includes('\0')||[...input].length>MAX_DELEGATION_INPUT_CHARS)
        throw Error('invalid_input');
      try{return await turn.send(input.replace(/\r\n/g,'\n'))?'accepted':'unknown';}
      catch{return 'unknown';} // Never replay a possibly submitted message.
    },
    delegate(provider: Provider, request: BridgeRequest, signal?: AbortSignal, turn:TurnOptions={}) {
      return task(provider, () => {
        const input = structuredClone(request);
        if (!canWrite && (input?.mode === 'implement' || input?.mode === 'verify'))
          throw Error('writes_disabled');
        const abort = signal ? AbortSignal.any([signal,shutdown.signal]) : shutdown.signal;
        if (!native) return delegate(input,abort,runtime,provider);
        // Close the writer before resuming the same thread with a different sandbox.
        const isolated=provider==='agy' && native.reuseAgy===true ? undefined : createPool();
        const registerSteering=(id:string,send:Steering,signal:AbortSignal)=>{
          live.set(id,{provider,send,signal});
          signal.addEventListener('abort',()=>live.delete(id),{once:true});
        };
        return delegate(input,abort,{...runtime,pool:isolated??pool,native,turn:{...turn},registerSteering},provider)
          .finally(()=>isolated?.closeServers());
      });
    },
    compact(provider:Provider, options:{conversationId:string; expectedSessionId:string; projectDir?:string; model?:string; effort?:string}, signal?:AbortSignal){
      return task(provider,async()=>{
        const {conversationId,expectedSessionId,projectDir,model,effort}=options;
        if(!native||!expectedSessionId||!conversationId)return {status:'invalid_native_session',dispatched:false};
        const abort=signal?AbortSignal.any([signal,shutdown.signal]):shutdown.signal;
        const isolated=provider==='agy' && native.reuseAgy===true?undefined:createPool();
        try{
          return await delegate({conversationId,projectDir,model,effort,mode:'ask',input:'/compact',timeoutMs:180000},
            abort,{...runtime,pool:isolated??pool,native,compact:true,turn:{expectedSessionId,project:projectDir}},provider);
        }finally{await isolated?.closeServers();}
      });
    },
    async releaseIdleAgy(conversationId:string) {
      await pool.releaseIdleAgy(conversationId.toLowerCase());
    },
    recoverBinding(provider:Provider, request:{conversationId:string;expectedSessionId:string;projectDir?:string}) {
      return task(provider,async()=>{
        if (!native) return false;
        return recoverBinding(state,provider,structuredClone(request),async id=>{
          const messages=await nativeTranscript(state,provider,id,{appServerHome:config.appServerHome});
          return messages.some(m=>m.role==='user' && m.text?.trim());
        },config.appServerHome).catch(()=>false);
      });
    },
    session(provider: Provider, request: SessionRequest) {
      return task(provider, () => session(structuredClone(request),runtime,provider));
    },
    close() {
      return closing ??= Promise.resolve().then(async () => {
        shutdown.abort();
        await Promise.allSettled([...active]);
        await pool.closeServers();
      });
    }
  };
}

export {codexStatus,agyStatus,nativeTranscript,removeNative,geminiList,geminiUsage,codexUsage,codexMessages,receive as receiveAcpMessage} from './clients.mjs';
