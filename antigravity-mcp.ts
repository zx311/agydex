import {acceptsTasks, MODERN_VERSION, NativeWaits, TASK_EXTENSION} from './src/mcp-tasks.ts';
import {readFileSync} from 'node:fs';
import {createInterface} from 'node:readline';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {delegate, MAX_DELEGATION_INPUT_CHARS, MAX_DELEGATION_PATHS, session, validate, validateAgy, validateSession} from './src/bridge.ts';
import {validateConfigObject, type AutoOpenDashboard} from './src/config.ts';
import {bridgeConfig} from './launcher.mjs';
import {closeServers} from './src/adapters/select.ts';
import {dashboardPath, startDashboard, type DashboardHandle} from './src/dashboard-server.ts';
import {ASYNC_DEFAULT_TIMEOUT_MS, jobWaitLimit, JobManager, MIN_JOB_WAIT_MS, validateJobRequest} from './src/jobs.ts';

import {modes} from './src/adapters/types.ts';
const versions = ['2025-11-25','2025-06-18','2025-03-26','2024-11-05'];
const MAX_RPC_LINE_BYTES = 1024 * 1024;
const bridgeVersion = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
const projectDir = {type:'string',description:'Absolute project directory.'};
const sizing = 'First shorten only redundant text. Preserve intent, scope, constraints, necessary examples and acceptance checks. Never split just to hit 3000. Stage independent deliverables separately; split a single large step only if still over 4000 or too large to execute safely.';
const takeover = 'On terminal quota (including rate limits), the host should take over within existing authorization. Inspect available changes, outputs and checks, preserve valid work, finish and verify only the remainder. Respect read-only and independent review requirements. Report blockers if unable. Do not blindly retry.';
const input = {type:'string',minLength:1,maxLength:MAX_DELEGATION_INPUT_CHARS,
  description:'Aim <=3000 Unicode chars. Keep goal, scope, syntax/style/compatibility constraints, key examples, acceptance and sandbox-only checks.'};
const paths = {type:'array',maxItems:MAX_DELEGATION_PATHS,items:{type:'string'},description:'Up to 5 task-relative paths. Omit auto-discovered rule files unless they are task targets.'};
const conversationId = {type:'string',format:'uuid',
  description:'Current Antigravity Conversation ID or stable per-chat Codex UUID. Never share across chats.'};
const sessionConversationId = {type:'string',minLength:1,maxLength:512,
  description:'Target host conversation UUID (required for status/reset/set_overrides; optional filter for list; legacy IDs accepted for status/reset cleanup).'};
const reviewContext = {type:'string',maxLength:6000,description:'Optional review-only short approved excerpt or constraints.'};
const requestKey = {type:'string',format:'uuid',description:'Save distinct UUID for each authorized step or correction. Reuse on timeout/lost reply.'};
const reviewBase = {type:'string',description:'Optional review-only baseline commit (HEAD or 7-64 hex) with explicit text paths for bounded diff.'};
const runningGuidance = 'Follow nextAction directly on this job unless RPC limits require bounded wait. No routine progress probes or duplicate work.';
const hostGuidance = [
  '1:1 host-to-child binding: use Antigravity Conversation ID or generate one UUID per Codex conversation. Never borrow IDs from list or share across chats. Only explicit user requests permit newSession/ephemeral.',
  'Follow the user’s latest delegation and role choices, including corrections. Skip cost estimates.',
  'Derive authorized briefs yourself. Ask only for missing critical intent or consent. Respect user assignments. Keep one owner per deliverable and check. Keep host-only checks local. For blind reviews, withhold prior conclusions. Otherwise, when you already analyzed or designed the plan, pass known locations, facts, decisions and constraints, reuse the agreed plan, and leave unread implementation details to the child unless results affect the plan, evidence is missing, or new risks appear. Omit host prompts and project rule text. Summarize essential approved constraints if discovery is off or unavailable (e.g. scratch).',
  `Check completeness and ambiguity before sending. Scale detail to complexity for first-pass accuracy. Budget 3000 Unicode code points (max ${MAX_DELEGATION_INPUT_CHARS}). Remove only redundancy before staging. No cumulative cap. Send deltas only with valid same-child context, restoring missing, uncertain or stale details.`,
  'Use fewest safe steps. Stage independent deliverables separately. Split cohesive work only if still over limit or unsafe in one step. Avoid bundling large rewrites.',
  'Reuse verified deliverables without needless rewriting. For one step report once. For multiple steps post a plan, delegate serially, report results and verification or blockers in 1-2 chat sentences before each next step, then close with key outcomes, checks and gaps only.',
  'For long jobs with a matching job tool use async and omit initialWaitMs by default. While running follow nextAction, looping in one host tool call when supported. Under an RPC deadline use the longest safe bounded wait. Resume pending calls after a host yield. Set the outer yield long enough for the step when possible. On RPC timeout wait on the original requestKey as jobId with the original conversationId without redispatch. Avoid duplicate edits and early acceptance work. Skip routine status, transcript, file and dashboard probes. Inspect on request, lost replies or concrete trouble. On done check result.status without polling again.',
  'Use returned progress directly to advance planned steps. Skip routine per-step audits, logs, retests and fixes; avoid re-reading confirmed context or full-file code reviews between steps, and defer host-only tests and lint to final verification unless a later step depends on them. Address explicit failures, blockers, serious errors, hard constraint violations or safety risks immediately, inspecting only the affected slice. Pause affected steps only.',
  'At completion verify combined results against original requirements using existing evidence, git diff or quiet lint as applicable. Batch remaining fixes and verify them.',
  'Respect authorization, read-only scope and independent review. Report blockers. On terminal quota take over per returned hostGuidance.'
].join(' ');
const stagedReview = 'The parent host plans stages and posts user updates; return this single review step result.';
const dashboardGuidance = (mode: AutoOpenDashboard) => mode === 'off'
  ? 'Use open_dashboard when the user asks to view the AgyDex local dashboard.'
  : mode === 'browser'
    ? `For dashboard.url or open_dashboard url, navigate to that loopback URL in the built-in side-panel browser (reuse 127.0.0.1 tab at pathname ${dashboardPath}). Only navigate; do not inspect dashboard content. If unavailable, offer the link.`
    : `For dashboard.url or open_dashboard url, share the loopback link. Only on request open in the built-in side-panel browser (reuse 127.0.0.1 tab at pathname ${dashboardPath}).`;
const initialWaitMs = (limit:number) => ({type:'integer',minimum:0,maximum:limit,
  description:`Omit by default. Override only for early return or RPC limits. Async first wait only, 0 for immediate return or ${MIN_JOB_WAIT_MS}-${limit} ms.`});
const asyncOption = (limit:number) => ({type:'boolean',description:`Background (${ASYNC_DEFAULT_TIMEOUT_MS / 1000}s default). Use native waits when negotiated, otherwise wait up to ${limit / 1000}s inline. Use done.result or follow running.nextAction.`});
const jobSchema = (limit:number) => ({
  type:'object',additionalProperties:false,required:['action'],properties:{
    action:{type:'string',enum:['status','wait','join','cancel','list']},
    jobId:{type:'string',description:'Job UUID from an async delegation call.'},
    conversationId:{type:'string',format:'uuid',description:'Pass the original conversation UUID for status/wait/join/cancel of owned jobs. Optional filter on list (metadata only).'},
    waitMs:{type:'integer',minimum:MIN_JOB_WAIT_MS,maximum:limit,description:`Bounded wait ms for action=wait (default/max ${limit}).`}
  }
});
const codexWait = jobWaitLimit('codex');
const agyWait = jobWaitLimit('agy');
const timeoutSchema = {type:'integer',minimum:100,maximum:3600000};
const reviewModes = ['ask','analyze','plan','review'];
const dashboardTool = {
  name:'open_dashboard',
  description:`Start or reuse the local AgyDex Web Dashboard (127.0.0.1${dashboardPath}) when the user asks to open the AgyDex or bridge dashboard, settings, bindings, or read-only transcripts.`,
  inputSchema:{type:'object',additionalProperties:false,properties:{}}
};
const codexSessionTool = {
  name:'codex_session',description:'Locally inspect, reset, or set per-conversation model/effort overrides (conversationId required except list; default scope ro, all for list; null clears override).',
  inputSchema:{type:'object',additionalProperties:false,required:['action'],properties:{
    action:{type:'string',enum:['status','reset','list','set_overrides']},conversationId:sessionConversationId,projectDir,
    scope:{type:'string',enum:['ro','rw-scratch','rw-workspace','all']},
    model:{type:['string','null']},effort:{type:['string','null']}
  }}
};
const codexJobTool = {
  name:'codex_job',description:'Inspect, wait/join, cancel, or list background ask_codex jobs. Wait wakes on completion; repeat wait only while running with the same jobId.',
  inputSchema:jobSchema(codexWait)
};
const reviewCodexTool = {
  name:'review_codex', description:`Read-only Codex inquiry for subagents. ${stagedReview} Use the subagent Conversation ID.`,
  inputSchema:{type:'object',additionalProperties:false,required:['input','requestKey','conversationId'],properties:{
    input,mode:{type:'string',enum:reviewModes},
    newSession:{type:'boolean',description:'New child only on explicit user request.'},
    ephemeral:{type:'boolean',description:'Unbound one-off only on explicit user request.'},async:asyncOption(codexWait),initialWaitMs:initialWaitMs(codexWait),
    model:{type:'string'},effort:{type:'string'},timeoutMs:timeoutSchema,
    requestKey,conversationId,projectDir,reviewBase,reviewContext,paths
  }}
};
function buildToolList(readOnly = false) {
  const askProperties: Record<string, any> = {
    input, mode:{type:'string',enum:readOnly ? reviewModes : modes,default:'ask',
      description:'Read-only modes allow local inspection, no edits or tests. In implement/verify assign only sandbox-local targeted checks. No network or elevation.'},
    requestKey,conversationId,projectDir,reviewBase,reviewContext,paths,
    newSession:{type:'boolean',description:'New child only on explicit user request.'},
    ephemeral:{type:'boolean',description:'Unbound one-off only on explicit user request.'},
    async:asyncOption(codexWait),initialWaitMs:initialWaitMs(codexWait),
    fork:{type:'boolean',description:'Fork existing read-only binding for this conversationId in app-server.'},
    maxCommands:{type:'integer',minimum:1,maximum:1000,description:'App-server command limit.'},
    model:{type:'string'},effort:{type:'string'},
    timeoutMs:timeoutSchema
  };
  if (!readOnly) {
    askProperties.allowWrite = {type:'boolean'};
    askProperties.writeTarget = {type:'string',enum:['scratch','workspace']};
  }
  return [{
    name:'ask_codex',
    description: readOnly
      ? 'Delegate an authorized read-only request to Codex. Use async for long tasks.'
      : 'Delegate an authorized request to Codex. Writing/verify require allowWrite (default scratch). Stop automatic retries on Windows sandbox setup errors. Use async for long tasks.',
    inputSchema:{type:'object',additionalProperties:false,required:['input','requestKey','conversationId'],properties:askProperties}
  }, codexSessionTool, codexJobTool, reviewCodexTool, dashboardTool];
}
const toolList = buildToolList(false);

function buildReverseTools(readOnly = false) {
  const askProperties: Record<string, any> = {
    input,mode:{type:'string',enum:readOnly ? reviewModes : modes,default:'ask',
      description:'Read-only: native reads only. Implement: native reads and edits, no shell even for search. Supply known paths and keep command checks with the host. Only verify permits assigned targeted sandbox checks.'},
    requestKey,conversationId,projectDir,reviewBase,reviewContext,paths,
    newSession:{type:'boolean',description:'New child only on explicit user request.'},
    ephemeral:{type:'boolean',description:'Unbound one-off only on explicit user request.'},
    async:asyncOption(agyWait),initialWaitMs:initialWaitMs(agyWait),
    model:{type:'string'},effort:{type:'string'},
    timeoutMs:timeoutSchema
  };
  if (!readOnly) {
    askProperties.allowWrite = {type:'boolean'};
    askProperties.writeTarget = {type:'string',enum:['scratch','workspace']};
  }
  return [{
    name:'ask_agy',
    description: readOnly
      ? 'Delegate an authorized read-only request to Google Antigravity. New project read-only sessions require >=1 relative path. Use async for long tasks.'
      : 'Delegate an authorized request to Google Antigravity. New project read-only sessions require >=1 relative path. Writing/verify require allowWrite (default scratch). Use async for long tasks.',
    inputSchema:{type:'object',additionalProperties:false,required:['input','requestKey','conversationId'],properties:askProperties}
  },{
    ...codexSessionTool, name:'agy_session', description:'Locally inspect, reset, or set overrides on Antigravity bindings (conversationId required except list; default scope ro, all for list; null clears override).',
    inputSchema:{...codexSessionTool.inputSchema,properties:{...codexSessionTool.inputSchema.properties,scope:{type:'string',enum:readOnly ? ['ro','all'] : ['ro','rw-scratch','rw-workspace','all']}}}
  },{
    name:'agy_job',description:'Inspect, wait/join, cancel, or list background ask_agy jobs. Cancelling wait/join leaves the job running.',
    inputSchema:jobSchema(agyWait)
  }, dashboardTool];
}
const reverseTools = buildReverseTools(false);

export function serve(input = process.stdin, output = process.stdout, ask = delegate, manage = session, client: 'codex'|'antigravity' = 'antigravity', receiptState?:string, options: {readOnly?: boolean; autoOpenDashboard?: AutoOpenDashboard} = {}) {
  const reverse = client === 'codex';
  const readOnly = !!options.readOnly;
  const provider = reverse ? 'agy' : 'codex';
  const tools = reverse ? (readOnly ? buildReverseTools(true) : reverseTools) : (readOnly ? buildToolList(true) : toolList);
  const waitLimit = jobWaitLimit(provider);
  const runningReceipt = (result, conversationId?: string) => ({...result,hostGuidance:runningGuidance,nextAction:{tool:provider+'_job',arguments:
    {action:'wait',jobId:result.jobId,waitMs:waitLimit,...(conversationId ? {conversationId} : {})}}});
  const active = new Map<string | number,AbortController>();
  const jobs = new JobManager(receiptState);
  const waits = new NativeWaits();
  const serverInfo = {name:'agydex',version:bridgeVersion};
  const instructions = () => [hostGuidance, ...(reverse ? [] : [stagedReview]), dashboardGuidance(resolveAutoDashboard())].join(' ');
  let dashboard: Promise<DashboardHandle> | undefined;
  const dashboardOffered = new Set<string>();
  const rememberDashboardOffer = (key: string) => {
    if (dashboardOffered.size >= 256) dashboardOffered.delete(dashboardOffered.values().next().value!);
    dashboardOffered.add(key);
  };
  let closed = false;
  const resolveAutoDashboard = (): AutoOpenDashboard => {
    if (options.autoOpenDashboard) return options.autoOpenDashboard;
    try {
      const cfg = validateConfigObject(JSON.parse(readFileSync(bridgeConfig(fileURLToPath(new URL('.', import.meta.url))), 'utf8').replace(/^\uFEFF/, '')));
      return cfg.autoOpenDashboard ?? 'link';
    } catch { return 'link'; }
  };
  function ensureDashboard() {
    dashboard ??= startDashboard({state:receiptState}).catch(error => {
      dashboard = undefined;
      throw error;
    });
    return dashboard;
  }
  const send = value => { if (!output.writableEnded && !output.destroyed) output.write(JSON.stringify({jsonrpc:'2.0',...value})+'\n'); };
  async function dispatch(line: string) {
    if (!line.trim()) return;
    if (Buffer.byteLength(line, 'utf8') > MAX_RPC_LINE_BYTES) {
      send({id:null,error:{code:-32600,message:'Request too large'}}); return;
    }
    let msg;
    try {msg = JSON.parse(line);} catch {send({id:null,error:{code:-32700,message:'Parse error'}}); return;}
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      send({id:msg?.id ?? null,error:{code:-32600,message:'Invalid request'}}); return;
    }
    const {id, method, params} = msg;
    if (method === 'notifications/cancelled') {active.get(params?.requestId)?.abort(); return;}
    if (id === undefined) return;
    if (typeof id !== 'string' && typeof id !== 'number') {
      send({id:null,error:{code:-32600,message:'Invalid request ID'}}); return;
    }
    const meta = params?._meta;
    const version = meta?.['io.modelcontextprotocol/protocolVersion'];
    const modern = version === MODERN_VERSION || method === 'server/discover';
    const reply = result => send({id,result:modern ? {
      resultType:'complete', _meta:{'io.modelcontextprotocol/serverInfo':serverInfo}, ...result
    } : result});
    const error = (code,message,data = undefined) => send({id,error:{code,message,data}});
    if (active.has(id)) return error(-32600,'Duplicate request ID');
    if (version !== undefined && version !== MODERN_VERSION && !versions.includes(version))
      return error(-32022,'Unsupported protocol version',{supported:[MODERN_VERSION,...versions],requested:version});
    switch (method) {
      case 'server/discover':
        return reply({
          supportedVersions:[MODERN_VERSION,...versions], ttlMs:0, cacheScope:'private',
          capabilities:{tools:{},extensions:{[TASK_EXTENSION]:{}}},
          instructions:instructions() + ' Native tasks track async waits only. To stop execution use ' +
            provider + '_job cancel with the original requestKey as jobId and original conversationId.'
        });
      case 'initialize':
        return reply({
          protocolVersion:versions.includes(params?.protocolVersion) ? params.protocolVersion : versions[0],
          capabilities:{tools:{}},serverInfo,instructions:instructions()
        });
      case 'ping': return reply({});
      case 'tools/list': return reply({tools,...(modern ? {ttlMs:0,cacheScope:'private'} : {})});
      case 'tasks/get':
      case 'tasks/update':
      case 'tasks/cancel': {
        if (!modern || process.env.AGENT_BRIDGE_CHAIN) return error(-32601,'Method not found');
        const taskId = params?.taskId;
        if (typeof taskId !== 'string' || !taskId) return error(-32602,'invalid_task_id');
        const snapshot = waits.get(taskId);
        if (!snapshot) return error(-32602,'task_not_found');
        if (method === 'tasks/get') return reply(snapshot);
        if (method === 'tasks/update') {
          const responses = params.inputResponses;
          if (!responses || typeof responses !== 'object' || Array.isArray(responses))
            return error(-32602,'invalid_input_responses');
          // No interactive input is requested. Ignore stale responses per SEP-2663.
          return reply({});
        }
        waits.cancel(taskId);
        return reply({});
      }
      case 'tools/call': {
        if (params?.task !== undefined) return error(-32601,'Legacy task augmentation is not supported');
        if (process.env.AGENT_BRIDGE_CHAIN) {
          return reply({isError:true,content:[{type:'text',text:JSON.stringify({status:'recursive_call'})}]});
        }
        const review = params?.name === 'review_codex';
        const isDashboard = params?.name === 'open_dashboard';
        const isJob = params?.name === 'codex_job' || params?.name === 'agy_job';
        if (!tools.some(tool => tool.name === params?.name)) return error(-32602,'Unknown tool');
        if (isDashboard) {
          const args = params.arguments ?? {};
          if (typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) return error(-32602,'invalid_arguments');
          try {
            const handle = await ensureDashboard();
            return reply({isError:false,content:[{type:'text',text:JSON.stringify({status:'ok',url:handle.issueLaunchUrl(),origin:handle.origin})}]});
          } catch { return error(-32603,'Dashboard failed to start'); }
        }
        if (isJob) {
          let jobReq;
          try { jobReq = validateJobRequest(params.arguments,provider); }
          catch (err) { return error(-32602, err.message); }
          const controller = new AbortController();
          active.set(id, controller);
          try {
            const result = await jobs.handle(jobReq, provider, controller.signal);
            return reply({isError:result.status === 'job_not_found',content:[{type:'text',text:JSON.stringify(result.status === 'running' ? runningReceipt(result, jobReq.conversationId) : result)}]});
          } catch { return error(-32603,'Local bridge failed'); }
          finally { active.delete(id); }
        }
        const isAsk = params.name === 'ask_agy' || params.name === 'ask_codex' || review;
        let args = params.arguments;
        let runAsync = false;
        let firstWait: number | undefined;
        if (review) {
          if (!args || typeof args !== 'object' || Array.isArray(args) ||
              Object.keys(args).some(key => !['input','mode','projectDir','paths','reviewBase','reviewContext','conversationId','newSession','ephemeral','async','initialWaitMs','timeoutMs','model','effort','requestKey'].includes(key)) ||
              !reviewModes.includes(args.mode ?? 'review')) return error(-32602,'Read-only review arguments required');
          args = {...args,mode:args.mode ?? 'review'};
        }
        if (readOnly && (params.name === 'ask_codex' || params.name === 'ask_agy') && args && typeof args === 'object' && !Array.isArray(args)) {
          if (args.allowWrite !== undefined || args.writeTarget !== undefined || (args.mode !== undefined && !reviewModes.includes(args.mode))) {
            return error(-32602,'Read-only server mode');
          }
        }
        if (isAsk && args && typeof args === 'object' && !Array.isArray(args) && Object.hasOwn(args, 'async')) {
          if (typeof args.async !== 'boolean') return error(-32602, 'invalid_arguments');
          runAsync = args.async;
          const rest = {...args};
          delete rest.async;
          // Waiting is transport policy, not part of the child request or idempotency key.
          if (Object.hasOwn(rest, 'initialWaitMs')) {
            const ms = rest.initialWaitMs;
            if (!runAsync || !Number.isInteger(ms) || (ms !== 0 && ms < MIN_JOB_WAIT_MS) || ms > waitLimit)
              return error(-32602,'invalid_initial_wait');
            firstWait = ms;
            delete rest.initialWaitMs;
          } else if (runAsync) firstWait = waitLimit;
          args = rest;
        }
        const key = args?.requestKey;
        if (isAsk && args && typeof args === 'object') {
          args = {...args};
          delete args.requestKey;
        }
        try {
          if (!isAsk) validateSession(args,provider);
          else args = reverse ? validateAgy(args) : validate(args);
        }
        catch (err) {
          if (err.message === 'input_too_long') return error(-32602,err.message,{maxLength:MAX_DELEGATION_INPUT_CHARS,hint:`No job started. Aim for 3000 characters or fewer. ${sizing} Do not retry unchanged.`});
          if (err.message === 'conversation_required' || err.message === 'invalid_conversation') {
            return error(-32602,err.message,{hint:isAsk
              ? 'No job started. Pass the current host conversation UUID as conversationId for 1:1 binding (in Antigravity use Conversation ID; otherwise generate one fresh non-placeholder UUID for this conversation and reuse it only within this conversation), or set ephemeral: true for an explicit one-off session.'
              : 'Provide conversationId (required for status, reset, and set_overrides; use action "list" to inspect bindings).'});
          }
          if (err.message !== 'write_consent_required') return error(-32602, err.message);
          return reply({isError:true,content:[{type:'text',text:JSON.stringify({status:err.message})}]});
        }
        const controller = new AbortController();
        active.set(id,controller);
        try {
          if (isAsk) {
            if (typeof key !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(key)) return error(-32602,'request_key_required');
            const timeoutMs = args.timeoutMs ?? (runAsync ? ASYNC_DEFAULT_TIMEOUT_MS : 120000);
            const started = jobs.start(provider,args.mode ?? 'ask',timeoutMs,
              async signal => {
                const result = await ask({...args,timeoutMs},signal,{waitForLock:runAsync},provider);
                return result.status === 'quota' ? {...result,hostGuidance:takeover} : result;
              },key,JSON.stringify([params.name,Object.keys(args).sort().map(k=>[k,args[k]])]),args.conversationId);
            const accepted = 'accepted' in started;
            const dashKey = args.conversationId ?? '__ephemeral__';
            const dashMode = accepted && args.projectDir && !dashboardOffered.has(dashKey) ? resolveAutoDashboard() : 'off';
            const projectDashboard = accepted && args.projectDir && dashMode !== 'off' ? ensureDashboard().catch(() => undefined) : undefined;
            const collect = async (signal: AbortSignal, waitMs?: number) => {
              let result: any = started;
              if (accepted) {
                const {accepted: _, ...receipt} = started;
                result = receipt;
              }
              if (started.status === 'running' && waitMs !== 0) {
                const job = {jobId: started.jobId, conversationId: args.conversationId};
                result = await jobs.handle(waitMs === undefined ? {action:'join',...job} :
                  {action:'wait',...job,waitMs},provider,signal);
              }
              if (!runAsync && result.status === 'done') result = {...result.result,jobId:result.jobId};
              if (result.status === 'running') result = runningReceipt(result, args.conversationId);
              if (projectDashboard && !dashboardOffered.has(dashKey) && !signal.aborted && (result.status === 'running' || result.status === 'ok' || (result.status === 'done' && result.result?.status === 'ok'))) {
                const handle = await projectDashboard;
                if (handle && !closed && !dashboardOffered.has(dashKey) && !signal.aborted) {
                  rememberDashboardOffer(dashKey);
                  result = {...result,dashboard:{url:handle.issueLaunchUrl(),mode:dashMode}};
                }
              }
              return {isError:!['running','done','ok'].includes(result.status),content:[{type:'text',text:JSON.stringify(result)}]};
            };
            // Only default async waits are eligible. Explicit first-wait budgets,
            // sync calls and existing receipts retain their original semantics.
            if (runAsync && started.status === 'running' && acceptsTasks(meta) &&
                !Object.hasOwn(params.arguments,'initialWaitMs')) {
              // A native working response cannot carry the one-use dashboard URL.
              // Bound only the first project wait; later waits can run to completion.
              const linkWait = projectDashboard ? (dashMode === 'browser' ? 0 : waitLimit) : undefined;
              const task = waits.start(started.timeoutMs, signal => collect(signal, linkWait));
              if (task) return reply(task);
            }
            return reply(await collect(controller.signal, firstWait));
          }
          const result = await manage(args,{},provider);
          return reply({isError:result.status !== 'ok',content:[{type:'text',text:JSON.stringify(result)}]});
        } catch { return error(-32603,'Local bridge failed'); }
        finally { active.delete(id); }
      }
      default: return error(-32601,'Method not found');
    }
  }
  const lines = createInterface({input,crlfDelay:Infinity});
  lines.on('line',line => {void dispatch(line);});
  lines.on('close',() => {
    closed = true;
    for (const controller of active.values()) controller.abort();
    waits.close();
    jobs.abortAll();
    void closeServers();
    void dashboard?.then(handle => handle.close()).catch(() => {});
  });
  return lines;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2);
  let client: 'codex' | 'antigravity' = 'antigravity';
  let readOnly = false;
  for (const arg of args) {
    if (arg === '--client=codex') client = 'codex';
    else if (arg === '--read-only') readOnly = true;
    else throw Error('invalid_client');
  }
  serve(process.stdin,process.stdout,delegate,session,client,undefined,{readOnly});
}
