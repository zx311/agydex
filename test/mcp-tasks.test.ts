import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {delegate} from '../src/bridge.ts';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {PassThrough} from 'node:stream';
import test from 'node:test';
import {serve} from '../antigravity-mcp.ts';
import {NativeWaits} from '../src/mcp-tasks.ts';
import {JobManager} from '../src/jobs.ts';

const extension = 'io.modelcontextprotocol/tasks';
const protocol = {'io.modelcontextprotocol/protocolVersion':'2026-07-28'};
const meta = {...protocol,'io.modelcontextprotocol/clientCapabilities':{extensions:{[extension]:{}}}};
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const body = (result: any) => JSON.parse(result.content[0].text);

async function fixture(t, name: string, autoOpenDashboard: 'off'|'browser'|'link' = 'off') {
  const state = await fs.mkdtemp(path.join(os.tmpdir(),'agydex-native-'));
  const input = new PassThrough(), output = new PassThrough();
  const provider = name === 'ask_agy' ? 'agy' : 'codex';
  const calls: any[] = [];
  const replies = new Map<number,any>();
  createInterface({input:output}).on('line', line => {
    const msg = JSON.parse(line);
    replies.set(msg.id,msg);
  });
  serve(input,output,async (args,signal,runtime,actual) => {
    const work = Promise.withResolvers<any>();
    calls.push({args,signal,runtime,actual,work});
    signal.addEventListener('abort',() => work.resolve({status:'cancelled'}),{once:true});
    if (args.input === 'timeout') setTimeout(() => work.resolve({status:'timed_out',sessionId:randomUUID()}),args.timeoutMs);
    if (args.input === 'instant') work.resolve({status:'ok',answer:'ready'});
    return work.promise;
  },undefined,provider === 'agy' ? 'codex' : 'antigravity',state,{autoOpenDashboard});
  t.after(async () => {
    input.end();
    await flush();
    output.end();
    await fs.rm(state,{recursive:true,force:true});
  });
  let serial = 0;
  const send = (method,params) => {
    const id = ++serial;
    input.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
    return id;
  };
  const rpc = async (method,params) => {
    const id = send(method,params);
    await flush();
    assert.ok(replies.has(id),method+' did not reply');
    return replies.get(id);
  };
  const args = {input:'wait',requestKey:randomUUID(),conversationId:randomUUID(),async:true};
  const submit = (request=args) => rpc('tools/call',{name,arguments:request,_meta:meta});
  const job = (action,request=args) => rpc('tools/call',{name:provider+'_job',arguments:{
    action,jobId:request.requestKey,conversationId:request.conversationId}});
  const task = (taskId,method='get') => rpc('tasks/'+method,{taskId,_meta:meta});
  return {state,provider,name,send,rpc,submit,job,task,calls,replies,args,input};
}

for (const name of ['ask_agy','ask_codex','review_codex']) {
  test(name+' negotiates SEP-2663 per request, preserves legacy waits and delivers one result', async t => {
    t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()});
    const {args,submit,rpc,task,calls,send,replies,input,provider} = await fixture(t,name);
    const discovery = (await rpc('server/discover',{_meta:protocol})).result;
    assert.equal(discovery.resultType,'complete');
    assert.deepEqual(discovery.capabilities.extensions[extension],{});
    assert.ok(discovery.supportedVersions.includes('2026-07-28'));
    assert.ok(discovery.instructions.includes(provider+'_job'));
    assert.deepEqual((await rpc('initialize',{protocolVersion:'2025-11-25'})).result.capabilities,{tools:{}});
    assert.equal((await rpc('tools/list',{_meta:protocol})).result.resultType,'complete');
    assert.equal((await rpc('tools/list',{})).result.resultType,undefined);
    const unknown = {'io.modelcontextprotocol/protocolVersion':'2099-01-01'};
    assert.equal((await rpc('tools/call',{name,arguments:args,_meta:unknown})).error.code,-32022);
    assert.equal((await rpc('tools/call',{name,arguments:args,task:{}})).error.code,-32601);
    for (const timeoutMs of [99,3600001]) {
      assert.equal((await submit({...args,timeoutMs})).error.code,-32602);
    }
    if (name === 'review_codex') {
      assert.equal((await submit({...args,mode:'implement',allowWrite:true})).error.code,-32602);
    }
    assert.equal(calls.length,0);
    const start = await submit();
    const seed = start.result;
    assert.equal(seed.resultType,'task');
    assert.equal(seed.status,'working');
    assert.notEqual(seed.taskId,args.requestKey);
    assert.ok(seed.ttlMs > 1_200_000);
    assert.ok(seed.pollIntervalMs > 0);
    assert.equal(calls[0].actual,provider);
    assert.equal(calls[0].runtime.waitForLock,true);
    assert.equal(calls[0].args.timeoutMs,1_200_000);
    assert.equal(calls[0].args._meta,undefined);
    assert.equal((await task(args.requestKey)).error.message,'task_not_found');
    assert.equal((await task(seed.taskId,'update')).error.code,-32602);
    assert.equal((await rpc('tasks/update',{taskId:seed.taskId,inputResponses:{},_meta:meta})).result.resultType,'complete');
    assert.equal((await rpc('tasks/list',{_meta:meta})).error.code,-32601);
    input.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:start.id}})+'\n');
    // A client without the extension on this call still gets a bounded wait.
    const plain = send('tools/call',{name,arguments:args,_meta:protocol});
    await flush();
    assert.ok(!replies.has(plain));
    t.mock.timers.tick(provider === 'agy' ? 290000 : 170000);
    await flush();
    const receipt = body(replies.get(plain).result);
    assert.equal(receipt.status,'running');
    assert.equal(receipt.nextAction.arguments.conversationId,args.conversationId);
    assert.equal(body((await submit({...args,initialWaitMs:0})).result).status,'running');
    const bounded = send('tools/call',{name,arguments:{...args,initialWaitMs:110},_meta:meta});
    await flush();
    t.mock.timers.tick(109);
    await flush();
    assert.ok(!replies.has(bounded));
    t.mock.timers.tick(1);
    await flush();
    assert.equal(body(replies.get(bounded).result).status,'running');
    t.mock.timers.tick(310000);
    assert.equal((await task(seed.taskId)).result.status,'working');
    assert.equal(calls.length,1);
    assert.equal(calls[0].signal.aborted,false);
    calls[0].work.resolve({status:'ok',answer:'private result'});
    await flush();
    const done = (await task(seed.taskId)).result;
    assert.equal(done.resultType,'complete');
    assert.equal(done.status,'completed');
    assert.equal(body(done.result).result.answer,'private result');
    assert.equal(body(done.result).jobId,args.requestKey);
    assert.equal((await task(seed.taskId,'cancel')).result.resultType,'complete');
    assert.deepEqual((await task(seed.taskId)).result,done);
    assert.equal(body((await submit()).result).status,'done');
    assert.equal(calls.length,1);
    const sync = await submit({...args,input:'instant',async:false,requestKey:randomUUID()});
    assert.equal(body(sync.result).answer,'ready');
    assert.equal(calls[1].args.timeoutMs,120000);
  });

  test(name+' isolates dropped waits, explicit execution cancellation, timeout and recovery', async t => {
    t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()});
    const {args,submit,job,task,calls,state,provider} = await fixture(t,name);
    const first = (await submit()).result;
    const second = (await submit()).result;
    assert.notEqual(first.taskId,second.taskId);
    assert.equal(calls.length,1);
    for (let i=0;i<2;i++) assert.equal((await task(first.taskId,'cancel')).result.resultType,'complete');
    assert.equal((await task(first.taskId)).result.status,'cancelled');
    assert.equal((await task(second.taskId)).result.status,'working');
    assert.equal(body((await job('status')).result).status,'running');
    assert.equal(body((await job('cancel',{...args,conversationId:randomUUID()})).result).status,'job_not_found');
    assert.equal(calls[0].signal.aborted,false);
    calls[0].work.resolve({status:'ok',answer:'survived host timeout'});
    await flush();
    assert.equal(body((await job('join')).result).result.answer,'survived host timeout');
    assert.equal((await task(first.taskId)).result.status,'cancelled');
    assert.equal((await task(second.taskId)).result.status,'completed');
    const cancelArgs = {...args,requestKey:randomUUID()};
    const cancelled = (await submit(cancelArgs)).result;
    assert.equal(body((await job('cancel',cancelArgs)).result).result.status,'cancelled');
    assert.ok(calls[1].signal.aborted);
    assert.equal(body((await task(cancelled.taskId)).result.result).result.status,'cancelled');
    const timed = {...args,input:'timeout',timeoutMs:150,requestKey:randomUUID(),ephemeral:true};
    const timedTask = (await submit(timed)).result;
    t.mock.timers.tick(149);
    assert.equal((await task(timedTask.taskId)).result.status,'working');
    t.mock.timers.tick(1);
    await flush();
    const result = body((await task(timedTask.taskId)).result.result);
    assert.equal(result.result.status,'timed_out');
    const restart = new JobManager(state);
    const saved = await restart.handle({action:'status',jobId:timed.requestKey,conversationId:args.conversationId},provider);
    assert.equal(saved.status,'recovery_only');
    assert.equal(saved.resultStatus,'timed_out');
    assert.equal(saved.sessionId,result.result.sessionId);
    t.mock.timers.tick(60_001);
    assert.equal((await task(timedTask.taskId)).error.message,'task_not_found');
    assert.equal(body((await job('status',timed)).result).result.status,'timed_out');
    assert.equal(calls.length,3);
    for (const file of await fs.readdir(path.join(state,'requests'))) {
      const data = await fs.readFile(path.join(state,'requests',file),'utf8');
      assert.ok(!data.includes('survived host timeout') && !data.includes(first.taskId));
    }
  });
}

test('native handle capacity is bounded, TTL and shutdown release only wait controllers', async t => {
  t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()});
  const waits = new NativeWaits();
  const signals: AbortSignal[] = [];
  const wait = (signal: AbortSignal) => { signals.push(signal); return new Promise<never>(()=>{}); };
  for (let i=0;i<64;i++) assert.ok(waits.start(100,wait));
  assert.equal(waits.start(100,wait),undefined);
  t.mock.timers.tick(60_100);
  assert.ok(signals.every(signal=>signal.aborted));
  assert.ok(waits.start(100,wait));
  waits.close();
  assert.ok(signals.at(-1)?.aborted);
});

test('native jobs preserve dispatched timeout bindings and resume with each adapter family', {timeout:15000}, async t => {
  for (const adapterName of ['exec','app-server','agy','agy-acp'] as const) {
    const reverse = adapterName.startsWith('agy');
    const state = await fs.mkdtemp(path.join(os.tmpdir(),'agydex-native-resume-'));
    const projectDir = path.join(state,'no-git');
    await fs.mkdir(projectDir);
    await fs.writeFile(path.join(projectDir,'input.txt'),'fixture');
    const input = new PassThrough(), output = new PassThrough();
    t.after(async () => {
      input.end();
      await flush();
      output.end();
      await fs.rm(state,{recursive:true,force:true});
    });
    const sessionId = randomUUID(), conversationId = randomUUID();
    const observed: any[] = [];
    const adapter = {
      name:adapterName,
      async execute(request,workspace,prompt,deadline,signal,onDispatch) {
        observed.push({request,deadline,signal});
        onDispatch();
        if (observed.length === 1) {
          await new Promise(resolve => setTimeout(resolve,Math.max(0,deadline-Date.now())));
          return {status:'timed_out',sessionId,commands:[]};
        }
        return {status:'ok',sessionId,answer:'resumed',commands:[]};
      }
    };
    serve(input,output,(req,signal,rt,provider) =>
      delegate(req,signal,{...rt,state,config:{},adapter},provider),
      undefined,reverse ? 'codex' : 'antigravity',state,{autoOpenDashboard:'off'});
    const responses = createInterface({input:output})[Symbol.asyncIterator]();
    let serial = 0;
    async function rpc(method,params) {
      input.write(JSON.stringify({id:++serial,jsonrpc:'2.0',method,params:{...params,_meta:meta}})+'\n');
      const reply = JSON.parse((await responses.next()).value);
      assert.equal(reply.error,undefined);
      return reply.result;
    }
    for (const first of [true,false]) {
      const args = {input:'inspect',async:true,conversationId,requestKey:randomUUID(),
        projectDir,paths:['input.txt'],timeoutMs:first ? 600 : 3000};
      const seed = await rpc('tools/call',{name:reverse ? 'ask_agy' : 'ask_codex',arguments:args});
      assert.equal(seed.resultType,'task');
      const receipt = await rpc('tools/call',{name:reverse ? 'agy_job' : 'codex_job',
        arguments:{action:'join',conversationId,jobId:args.requestKey}});
      const outcome = body(receipt).result;
      assert.equal(outcome.status,first ? 'timed_out' : 'ok',adapterName);
      assert.equal(outcome.sessionId,sessionId);
      assert.equal(outcome.turns,first ? 0 : 1);
      await flush();
      assert.deepEqual(body((await rpc('tasks/get',{taskId:seed.taskId})).result),body(receipt));
    }
    assert.equal(observed.length,2);
    assert.equal(observed[1].request.sessionId,sessionId);
  }
});

test('stdio entry exposes modern discovery, preserves legacy initialization and read-only tools', () => {
  const entry = fileURLToPath(new URL('../antigravity-mcp.ts',import.meta.url));
  for (const reverse of [false,true]) {
    const frames = [
      ['server/discover',{_meta:protocol}],
      ['tools/list',{_meta:protocol}],
      ['initialize',{protocolVersion:'2025-06-18'}],
      ['tools/list',{}],
      ['tasks/get',{taskId:randomUUID(),_meta:meta}]
    ];
    const input = frames.map(([method,params],id)=>JSON.stringify({jsonrpc:'2.0',id,method,params})).join('\n')+'\n';
    const proc = spawnSync(process.execPath,['--experimental-strip-types',entry,'--read-only',
      ...(reverse?['--client=codex']:[])],{input,encoding:'utf8',timeout:8000,windowsHide:true});
    assert.equal(proc.status,0,proc.stderr);
    const messages = proc.stdout.trim().split(/\r?\n/).map(line=>JSON.parse(line));
    assert.equal(messages.length,5);
    assert.equal(messages[0].result._meta['io.modelcontextprotocol/serverInfo'].name,'agydex');
    assert.deepEqual(messages[0].result.capabilities.extensions[extension],{});
    assert.equal(messages[1].result.cacheScope,'private');
    assert.equal(messages[2].result.protocolVersion,'2025-06-18');
    assert.deepEqual(messages[1].result.tools,messages[3].result.tools);
    const ask = messages[1].result.tools.find(tool=>tool.name===(reverse?'ask_agy':'ask_codex'));
    assert.equal(ask.inputSchema.properties.allowWrite,undefined);
    assert.equal(messages[4].error.code,-32602);
  }
});

test('closing the MCP process still aborts underlying work after a native wait was cancelled', async t => {
  for (const name of ['ask_codex','ask_agy']) {
    const {input,submit,task,calls} = await fixture(t,name);
    const seed = (await submit()).result;
    await task(seed.taskId,'cancel');
    assert.equal(calls[0].signal.aborted,false);
    input.end();
    await flush();
    assert.equal(calls[0].signal.aborted,true);
  }
});

test('terminal handles release capacity early without interrupting other callers', async t => {
  t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()});
  const waits = new NativeWaits();
  const ready = async () => ({isError:false,content:[]});
  const tasks = Array.from({length:64},()=>waits.start(1200000,ready)!);
  waits.cancel(tasks[0].taskId);
  await flush();
  assert.equal(waits.get(tasks[0].taskId)?.ttlMs,15000);
  assert.equal(waits.get(tasks[1].taskId)?.ttlMs,60000);
  t.mock.timers.tick(15000);
  assert.equal(waits.get(tasks[0].taskId),undefined);
  assert.ok(waits.start(1200000,ready));
  t.mock.timers.tick(45000);
  assert.equal(waits.get(tasks[1].taskId),undefined);
  waits.close();
});

test('native first project dashboard wait is bounded and the same job can be recovered', async t => {
  t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()});
  for (const name of ['ask_agy','ask_codex','review_codex']) {
    const mode = name === 'review_codex' ? 'browser' : 'link';
    const f = await fixture(t,name,mode);
    const request = {...f.args,projectDir:f.state,paths:['a.txt']};
    const seed = (await f.submit(request)).result;
    if (mode === 'link') t.mock.timers.tick(name === 'ask_agy' ? 290000 : 170000);
    let current;
    for (let i=0;i<100;i++) {
      current = (await f.task(seed.taskId)).result;
      if (current.status === 'completed') break;
      await new Promise(resolve=>setImmediate(resolve));
    }
    assert.equal(current.status,'completed');
    const receipt = body(current.result);
    assert.equal(receipt.status,'running');
    assert.match(receipt.dashboard.url,/launch=/);
    assert.equal(receipt.nextAction.arguments.jobId,request.requestKey);
    assert.equal(f.calls[0].signal.aborted,false);
    f.calls[0].work.resolve({status:'ok'});
    await flush();
    assert.equal(body((await f.job('status')).result).status,'done');
    assert.equal(f.calls.length,1);
  }
});
