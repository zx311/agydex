import type {Provider, Scope} from './adapters/types.ts';

// Trusted host options. Never accepted as fields of a model's BridgeRequest.
export interface NativePolicy {
  reuseAgy?: boolean;
  inputLimit?: 4000 | 8000;
  output?: 'text' | 'outcome';
  instructions: (turn:{provider:Provider; scope:Scope; mode:string; project:boolean; externalApproval?:boolean}) => string;
  contextDirectory?: string;
  approvalTimeoutMs?: number;
  agyTranscriptUsage?: boolean;
  externalApproval?: boolean;
  networkApproval?: boolean;
}
export interface TurnOptions {
  waitForCompletion?: boolean;
  project?: string;
  expectedSessionId?: string;
  onApproval?: (request:Approval, signal:AbortSignal) => Promise<boolean>;
  onProgress?: (phase:'thinking'|'tool'|'waiting'|'writing', kind?:string)=>void;
  onEvent?: (event:{type:'tool'|'text'|'dispatch'|'accepted'|'ready'; value:string}) => void;
}
export type Approval = {
  kind:'command'|'network'|'file';
  detail:string;
  cwd:string;
};
export type Steering = (input:string) => Promise<boolean>;
export interface NativeTurn extends TurnOptions {
  denial?: 'approval_timeout'|'approval_declined'|'permission_denied';
  compact?: boolean;
  registerSteering?: (send:Steering, signal:AbortSignal)=>void;
  instructions:string;
  text:boolean;
  agyTranscriptUsage?: boolean;
  externalApproval?:boolean;
  networkApproval:boolean;
  timeout:number;
}
export function emit(turn:NativeTurn|undefined,type:'tool'|'text'|'dispatch'|'accepted'|'ready',value:string) {
  try { turn?.onEvent?.({type,value}); } catch { /* Observers cannot change execution. */ }
}
// Per turn only. Never forward reasoning, tool arguments, IDs or results.
export function turnProgress(turn?:NativeTurn) {
  const tools=new Map<string,string>();
  function report(phase:'thinking'|'tool'|'waiting'|'writing',kind?:string){
    try{turn?.onProgress?.(phase,kind);}catch{ /* Observers cannot change execution. */ }
  }
  return {
    tool(id:unknown,kind:unknown,finished:boolean){
      if(!turn?.onProgress||typeof id!=='string'||!id)return;
      if(finished){
        if(!tools.delete(id))return;
      }else tools.set(id,typeof kind==='string'?kind.slice(0,60):tools.get(id)??'tool');
      if(tools.size)report('tool',tools.values().next().value);
      else report('waiting');
    },
    model(phase:'thinking'|'writing'){
      if(!tools.size)report(phase);
    }
  };
}
export async function approve(turn:NativeTurn|undefined, request:Approval, signal:AbortSignal) {
  if (!turn?.onApproval || signal.aborted || !request.detail.trim() || request.detail.length>8000) return false;
  const timer=AbortSignal.timeout(turn.timeout);
  const stop=AbortSignal.any([signal,timer]);
  let cancel:()=>void;
  const expired=new Promise<boolean>(resolve=>{cancel=()=>resolve(false);stop.addEventListener('abort',cancel,{once:true});});
  try {
    const allowed=await Promise.race([turn.onApproval(request,stop),expired])===true && !stop.aborted;
    if (!allowed) turn.denial=timer.aborted?'approval_timeout':'approval_declined';
    return allowed;
  } catch {turn.denial='permission_denied';return false;}
  finally {stop.removeEventListener('abort',cancel!);}
}
