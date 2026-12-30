import {run, childEnv, preflight, failure, type ExecFlags} from '../runner.ts';
import {fileURLToPath} from 'node:url';
import {codexContextArgs} from './codex-options.ts';
import {isWindowsSandboxSetupError, windowsSandboxSetupFailed} from './windows-sandbox.ts';
import type {CodexAdapter, ExecRequest} from './types.ts';
export function invocation(r: ExecRequest, workspace: string, prompt: string, flags?: ExecFlags) {
  const write = ['implement','verify'].includes(r.mode);
  const args = ['exec','--sandbox',write?'workspace-write':'read-only','-C',workspace,'--ignore-user-config','--ignore-rules','--skip-git-repo-check','--json',
    ...codexContextArgs,
    '-c','approval_policy="never"','-c','model_provider="openai"','-c','sandbox_workspace_write.network_access=false','-c','sandbox_workspace_write.exclude_tmpdir_env_var=true','-c','sandbox_workspace_write.exclude_slash_tmp=true',
    '-c','shell_environment_policy.set.AGENT_BRIDGE_CHAIN="antigravity>codex"'];
  if (r.ephemeral) args.push('--ephemeral');
  if (r.model) args.push('--model',r.model);
  args.push('--output-schema',fileURLToPath(new URL('./outcome.json',import.meta.url)));
  if (process.platform === 'win32') args.push('-c',write?'windows.sandbox="elevated"':'windows.sandbox="unelevated"');
  if (flags?.noReadMemories && !r.sessionId) args.push('--no-read-memories');
  if (flags?.noSubagents && !r.sessionId) args.push('--no-subagents');
  if (flags?.webSearch) args.push('--web-search','disabled');
  else args.push('-c','web_search="disabled"');
  if (r.effort) {
    if (flags?.effort) args.push('--effort',r.effort);
    else args.push('-c','model_reasoning_effort='+JSON.stringify(r.effort));
  }
  if (r.sessionId) args.push('resume',r.sessionId);
  return {args:[...args,'-'],input:prompt};
}

export function createExecAdapter(exe: string, invoke = run, authMode: 'chatgpt' | 'any' = 'chatgpt'): CodexAdapter {
  let flags: ExecFlags | undefined;
  return {
    name: 'exec',
    async prepare(cwd, deadline, signal) {
      flags = await preflight(exe, cwd, deadline, signal, invoke, authMode);
    },
    async execute(request, workspace, prompt, deadline, signal, onDispatch, onSession) {
      const call = invocation(request, workspace, prompt, flags);
      const guardWindowsSetup = process.platform === 'win32' && ['implement','verify'].includes(request.mode);
      if (signal?.aborted || Date.now() >= deadline) throw Error(signal?.aborted ? 'cancelled' : 'timed_out');
      if (request.sessionId) onSession?.(request.sessionId);
      onDispatch?.();
      let reportedSession = !!request.sessionId;
      const onLine = (line: string, stream: 'stdout' | 'stderr') => {
        if (!reportedSession && stream === 'stdout' && line.includes('thread.started')) {
          try {
            const event = JSON.parse(line);
            if (event?.type === 'thread.started' && typeof event.thread_id === 'string') {
              reportedSession = true;
              onSession?.(event.thread_id);
            }
          } catch { /* ignore malformed partial lines */ }
        }
        return guardWindowsSetup ? stopForSandboxSetupError(line, stream) : undefined;
      };
      const result = await invoke(exe, call.args, call.input, workspace, childEnv('antigravity>codex'),
        deadline - Date.now(), signal, undefined, guardWindowsSetup || onSession ? onLine : undefined);
      if (result.reason) {
        const info = partial(result.stdout);
        return {status: result.reason, ...(info.sessionId ? {sessionId: info.sessionId} : {}), ...(info.commands.length ? {commands: info.commands} : {})};
      }
      try { return parse(result); }
      catch { return {status: result.exitCode ? failure(result.stderr) : 'protocol_error'}; }
    }
  };
}
function stopForSandboxSetupError(line: string, stream: 'stdout' | 'stderr') {
  if (stream === 'stderr') return isWindowsSandboxSetupError(line) ? windowsSandboxSetupFailed : undefined;
  if (!isWindowsSandboxSetupError(line)) return;
  let event;
  try { event = JSON.parse(line); } catch { return; }
  const command = event?.type === 'item.completed' && event.item?.type === 'command_execution' && event.item.exit_code !== 0;
  const failure = event?.type === 'turn.failed' || (event?.type === 'error' && event.severity !== 'warning');
  const output = command ? event.item.aggregated_output : failure ? event.error?.message ?? event.message : undefined;
  return isWindowsSandboxSetupError(output) ? windowsSandboxSetupFailed : undefined;
}
function partial(stdout: string) {
  let sessionId: string | undefined;
  const commands: {exitCode: number | null; status: string}[] = [];
  for (const line of stdout.split(/\r?\n/).filter(Boolean)) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || typeof e !== 'object') continue;
    if (e.type === 'thread.started' && typeof e.thread_id === 'string') sessionId = e.thread_id;
    if (e.type === 'item.completed' && e.item?.type === 'command_execution')
      commands.push({exitCode: e.item.exit_code ?? null, status: e.item.status});
  }
  return {sessionId, commands};
}
export function parse(result) {
  let sessionId, tokenUsage, answer='', complete=false, error='', failed='', commands=[];
  for (const line of result.stdout.split(/\r?\n/).filter(Boolean)) {
    let e;
    try { e = JSON.parse(line); } catch { if (result.reason || result.exitCode) continue; throw Error(); }
    if (!e || typeof e !== 'object') {if (result.reason || result.exitCode) continue; throw Error();}
    if(e.type==='thread.started') sessionId=e.thread_id;
    if(e.type==='turn.completed') {
      complete=true;
      if (answer && !result.exitCode) error='';
      if (e.usage) tokenUsage={total:{
        inputTokens:e.usage.input_tokens,
        cachedInputTokens:e.usage.cached_input_tokens,
        outputTokens:e.usage.output_tokens,
        ...(e.usage.reasoning_output_tokens !== undefined ? {reasoningOutputTokens:e.usage.reasoning_output_tokens} : {})
      }};
    }
    if(e.type==='turn.failed') failed=e.error?.message || 'turn failed';
    if(e.type==='error' && e.severity!=='warning') {
      error=e.error?.message || e.message || error || 'cli error';
      if (e.severity==='fatal') failed ||= error;
    }
    if(e.type==='item.completed' && e.item?.type==='agent_message') answer=e.item.text;
    if(e.type==='item.completed' && e.item?.type==='command_execution') commands.push({exitCode:e.item.exit_code,status:e.item.status});
  }
  // A stream retry can emit error before a successful turn.completed.
  // Explicit turn failures and nonzero process exits remain authoritative.
  const terminalError = failed || error;
  const status=result.reason || (result.exitCode || terminalError ? failure(terminalError || result.stderr) : complete && answer ? 'ok':'protocol_error');
  if(status!=='ok') return {status,...(tokenUsage ? {tokenUsage} : {}),...(sessionId?{sessionId}:{}),...(answer?{answer}:{}),commands};
  try {
    const body=JSON.parse(answer);
    if (!['completed','partial','blocked'].includes(body.taskStatus) || typeof body.answer!=='string' ||
        !Array.isArray(body.testsRun) || !body.testsRun.every(item => typeof item === 'string') ||
        !Array.isArray(body.untested) || !body.untested.every(item => typeof item === 'string')) throw Error();
    const status = body.taskStatus === 'completed' ? 'ok' : body.taskStatus;
    if (status === 'ok' && !body.answer.trim()) return {status:'empty_response',sessionId,commands,answer:'',...(tokenUsage ? {tokenUsage} : {})};
    return {status,sessionId,...(tokenUsage ? {tokenUsage} : {}),answer:body.answer,testsRun:body.testsRun,untested:body.untested,commands};
  } catch {return {status:'protocol_error',sessionId,commands,answer:'',...(tokenUsage ? {tokenUsage} : {})}}
}
