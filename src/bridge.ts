import {delegate as coreDelegate,session as coreSession,type Runtime} from './core/src/bridge.ts';
import type {Provider,BridgeRequest} from './core/src/adapters/types.ts';
import {loadConfig,findAgy,findCodex} from './config.ts';
import {stateDir} from './state.ts';
import {scratchParent} from './projects.ts';
export * from './core/src/bridge.ts';

// MCP never opts into interactive host permissions. Preserve the dashboard's
// length-delimited transcript even when user text contains a second header.
const host={
  loadConfig,findAgy,findCodex,
  formatText(input:string,preamble:string[]){
    return [...preamble,'Mode: ask','Host request ('+input.length+' UTF-16 units):\n'+input].filter(Boolean).join('\n\n');
  }
};
function desktop(runtime:Runtime={}):Runtime{
  return {...runtime,state:runtime.state||stateDir(),scratch:runtime.scratch||scratchParent(),
    host,native:undefined,turn:undefined};
}
export function delegate(request:BridgeRequest,signal?:AbortSignal,runtime?:Runtime,provider:Provider='codex'){
  return coreDelegate(request,signal,desktop(runtime),provider);
}
export function session(request,runtime?:Runtime,provider:Provider='codex'){
  return coreSession(request,desktop(runtime),provider);
}
