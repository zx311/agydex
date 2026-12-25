import nodeFs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {PassThrough} from 'node:stream';
import {createInterface} from 'node:readline';
import {serve} from '../antigravity-mcp.ts';
import {dashboardPath} from '../src/dashboard-server.ts';
import {JobManager, ASYNC_DEFAULT_TIMEOUT_MS, validateJobRequest} from '../src/jobs.ts';

test('all delegation tools advertise and enforce prompt and path limits before dispatch', async t => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(),'bridge-path-limit-'));
  t.after(() => fs.rm(state,{recursive:true,force:true}));
  const paths = Array.from({length:6},(_,i) => `file-${i}.ts`);
  for (const client of ['antigravity','codex'] as const) {
    const input = new PassThrough(), output = new PassThrough();
    t.after(() => {input.end(); output.end();});
    const calls = [];
    serve(input,output,async request => {calls.push(request); return {status:'ok'};},undefined,client,state);
    const responses = createInterface({input:output})[Symbol.asyncIterator]();
    let id = 0;
    const rpc = async (method,params) => {
      input.write(JSON.stringify({jsonrpc:'2.0',id:++id,method,params}) + '\n');
      return JSON.parse((await responses.next()).value);
    };
    const hostInstructions = (await rpc('initialize',{})).result.instructions;
    assert.match(hostInstructions,/1:1 host-to-child binding/);
    assert.match(hostInstructions,/Never borrow IDs.*explicit user requests permit newSession/);
    assert.match(hostInstructions,/latest delegation and role choices, including corrections.*Skip cost estimates/);
    assert.doesNotMatch(hostInstructions,/work solo unless|BOTH sides likely save|Reassess before corrections/);
    assert.match(hostInstructions,/Check completeness and ambiguity.*Scale detail to complexity for first-pass accuracy/);
    assert.match(hostInstructions,/Derive authorized briefs yourself.*one owner per deliverable and check.*host-only checks local/);
    assert.match(hostInstructions,/For blind reviews, withhold prior conclusions.*already analyzed or designed the plan.*pass known locations, facts, decisions and constraints.*reuse the agreed plan.*leave unread implementation details to the child/);
    assert.match(hostInstructions,/Budget 3000 Unicode code points.*4000.*only redundancy.*No cumulative cap/);
    assert.match(hostInstructions,/deltas only with valid same-child context.*restoring missing/);
    assert.match(hostInstructions,/fewest safe steps.*independent deliverables.*only if still over limit or unsafe/);
    assert.match(hostInstructions,/Reuse verified deliverables.*one step report once.*post a plan.*delegate serially.*before each next step.*key outcomes, checks and gaps only/);
    assert.match(hostInstructions,/Use returned progress directly.*Skip routine per-step audits, logs, retests and fixes/);
    assert.match(hostInstructions,/omit initialWaitMs by default.*follow nextAction.*one host tool call.*longest safe bounded wait.*Resume pending calls/);
    assert.match(hostInstructions,/Avoid duplicate edits and early acceptance work.*Skip routine status, transcript, file and dashboard probes.*lost replies.*result.status without polling again/);
    assert.match(hostInstructions,/avoid re-reading confirmed context or full-file code reviews between steps.*defer host-only tests and lint to final verification unless a later step depends on them/);
    assert.match(hostInstructions,/explicit failures, blockers, serious errors, hard constraint violations or safety risks immediately.*inspecting only the affected slice.*Pause affected steps only/);
    assert.match(hostInstructions,/At completion verify combined results against original requirements.*existing evidence.*Batch remaining fixes and verify them/);
    assert.doesNotMatch(hostInstructions,/Check even ok|prefer the original child|two consecutive fixes/);
    assert.match(hostInstructions,/read-only scope and independent review.*terminal quota take over per returned hostGuidance/);
    assert.doesNotMatch(hostInstructions,/Do not blindly retry/);
    const listed = (await rpc('tools/list',{})).result.tools;
    const names = client === 'antigravity' ? ['ask_codex','review_codex'] : ['ask_agy'];
    for (const name of names) {
      const tool = listed.find(tool => tool.name === name);
      if (name === 'review_codex') {
        assert.match(tool.description,/parent host plans stages/i);
        assert.ok(tool.inputSchema.properties.model && tool.inputSchema.properties.effort && tool.inputSchema.properties.newSession);
      }
      assert.ok(tool.inputSchema.required.includes('conversationId'));
      const properties = tool.inputSchema.properties;
      assert.equal(properties.conversationId.format,'uuid');
      assert.match(properties.conversationId.description,/Never share across chats/);
      assert.match(properties.newSession.description,/explicit/);
      assert.match(properties.ephemeral.description,/explicit/);
      assert.doesNotMatch(properties.input.description,/Stage independent deliverables/);
      assert.match(properties.requestKey.description,/distinct UUID.*each authorized step or correction/);
      assert.equal(properties.paths.maxItems,5);
      assert.match(properties.paths.description,/Omit auto-discovered rule files unless they are task targets/);
      assert.match(hostInstructions,/Summarize essential approved constraints.*discovery is off.*scratch/);
      const limit = client === 'codex' ? 290000 : 170000;
      assert.equal(properties.initialWaitMs.maximum,limit);
      assert.equal(listed.find(t => t.name === (client === 'codex' ? 'agy_job' : 'codex_job')).inputSchema.properties.waitMs.maximum,limit);
      assert.match(properties.initialWaitMs.description,/Omit by default.*RPC limits/);
      assert.equal(properties.input.maxLength,4000);
      assert.match(properties.input.description,/3000.*goal, scope.*constraints, key examples, acceptance and sandbox-only checks/);
      for (const async of [false,true]) {
        const convId = randomUUID();
        const missingConv = (await rpc('tools/call',{name,arguments:{requestKey:randomUUID(),input:'Read only',projectDir:state,async}})).error;
        assert.equal(missingConv.message,'conversation_required');
        assert.match(missingConv.data.hint,/1:1 binding/);
        const args = {requestKey:randomUUID(),conversationId:convId,input:'Read only',projectDir:state,paths,async};
        assert.equal((await rpc('tools/call',{name,arguments:args})).error.message,'invalid_paths');
        const longInput = {...args,input:'查'.repeat(4001),paths:paths.slice(0,5)};
        const rejected = (await rpc('tools/call',{name,arguments:longInput})).error;
        assert.equal(rejected.message,'input_too_long');
        assert.match(rejected.data.hint,/3000.*shorten only redundant text.*acceptance checks.*split/);
        assert.equal(calls.length,0);
      }
    }
  }
  assert.deepEqual(await fs.readdir(state),[]);
});

test('all delegation routes distinguish quota, recovery and explicit corrections', async t => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(),'bridge-quota-'));
  t.after(() => fs.rm(state,{recursive:true,force:true}));
  for (const name of ['ask_codex','review_codex','ask_agy']) {
    const input = new PassThrough(), output = new PassThrough();
    t.after(() => {input.end(); output.end();});
    const reverse = name === 'ask_agy';
    const calls: Array<{conversationId?:string;input:string}> = [];
    serve(input,output,async request => {
      calls.push(request);
      return {status:request.input === 'Read only' ? 'quota' : 'ok',dispatched:true};
    },
      undefined,reverse ? 'codex' : 'antigravity',state,{autoOpenDashboard:'off'});
    const responses = createInterface({input:output})[Symbol.asyncIterator]();
    let id = 0;
    const call = async (name,args) => {
      input.write(JSON.stringify({jsonrpc:'2.0',id:++id,method:'tools/call',params:{name,arguments:args}})+'\n');
      const reply = JSON.parse((await responses.next()).value);
      assert.ifError(reply.error);
      return JSON.parse(reply.result.content[0].text);
    };
    for (const async of [false,true]) {
      const args = {input:'Read only',conversationId:randomUUID(),requestKey:randomUUID(),async};
      const receipt = await call(name,args);
      if (async) assert.equal(receipt.status,'done');
      const result = async ? receipt.result : receipt;
      assert.equal(result.status,'quota');
      assert.match(result.hostGuidance,/take over within existing authorization.*preserve valid work.*read-only/);
    }
    for (const async of [false,true]) {
      const original = {input:'Review A and B',conversationId:randomUUID(),requestKey:randomUUID(),async};
      const submit = async args => {
        const receipt = await call(name,args);
        return receipt.status === 'running' ? await call(reverse ? 'agy_job' : 'codex_job',{action:'join',jobId:receipt.jobId,conversationId:args.conversationId}) : receipt;
      };
      const first = await submit(original);
      assert.equal((first.result ?? first).status,'ok');
      assert.equal((await submit(original)).jobId,first.jobId);
      const correction = {...original,input:'B was omitted. Review B only.'};
      assert.equal((await submit(correction)).status,'request_key_conflict');
      const fixed = await submit({...correction,requestKey:randomUUID()});
      assert.equal((fixed.result ?? fixed).status,'ok');
      assert.notEqual(first.jobId,fixed.jobId);
      assert.deepEqual(calls.filter(c => c.conversationId === original.conversationId).map(c => c.input),
        [original.input,correction.input]);
    }
    assert.equal(calls.length,6);
  }
});

test('validateJobRequest enforces action, UUID jobId, and bounded waitMs', () => {
  const id = randomUUID();
  assert.equal(validateJobRequest({action:'wait',jobId:id,waitMs:170000}).waitMs,170000);
  assert.equal(validateJobRequest({action:'wait',jobId:id,waitMs:290000},'agy').waitMs,290000);
  assert.throws(() => validateJobRequest({action:'wait',jobId:id,waitMs:290001},'agy'),/invalid_wait/);
  assert.deepEqual(validateJobRequest({action: 'list'}), {action: 'list'});
  assert.deepEqual(validateJobRequest({action: 'list', conversationId: id.toUpperCase()}), {action: 'list', conversationId: id.toLowerCase()});
  assert.deepEqual(validateJobRequest({action: 'status', jobId: id}), {action: 'status', jobId: id});
  assert.deepEqual(validateJobRequest({action: 'status', jobId: id, conversationId: id}), {action: 'status', jobId: id, conversationId: id});
  assert.deepEqual(validateJobRequest({action: 'wait', jobId: id, waitMs: 500}), {action: 'wait', jobId: id, waitMs: 500});
  assert.deepEqual(validateJobRequest({action: 'cancel', jobId: id}), {action: 'cancel', jobId: id});
  for (const bad of [
    null, [], {}, {action: 'bogus'}, {action: 'list', jobId: id}, {action: 'list', conversationId: 'not-a-uuid'}, {action: 'status'},
    {action: 'status', jobId: 'not-a-uuid'}, {action: 'status', jobId: id, waitMs: 500},
    {action: 'wait', jobId: id, waitMs: 50}, {action: 'wait', jobId: id, waitMs: 170001},
    {action: 'cancel', jobId: id, extra: 1}
  ]) {
    assert.throws(() => validateJobRequest(bad));
  }
});

test('first accepted project delegation offers one authenticated dashboard link in both directions', async t => {
  const cases = [
    {client:'codex', name:'ask_agy', async:false},
    {client:'codex', name:'ask_agy', async:true},
    {client:'antigravity', name:'ask_codex', async:false},
    {client:'antigravity', name:'ask_codex', async:true},
    {client:'antigravity', name:'review_codex', async:true}
  ] as const;
  for (const {client,name,async} of cases) for (const immediate of async ? [false,true] : [false]) {
    await t.test(`${name} ${immediate ? 'immediate' : async ? 'inline' : 'synchronous'}`, async t => {
      const state = await fs.mkdtemp(path.join(os.tmpdir(),'bridge-launch-'));
      const input = new PassThrough(), output = new PassThrough();
      const finish = Promise.withResolvers<void>();
      t.after(async () => {
        finish.resolve();
        input.end();
        output.end();
        await fs.rm(state,{recursive:true,force:true});
      });
      serve(input,output,async request => {
        if (request.input === 'failed') return {status:'local_error'};
        if (immediate && request.input === 'project') await finish.promise;
        return {status:'ok'};
      },undefined,client,state);
      const responses = createInterface({input:output})[Symbol.asyncIterator]();
      let id = 0;
      const rpc = async (method,params) => {
        input.write(JSON.stringify({jsonrpc:'2.0',id:++id,method,params})+'\n');
        return JSON.parse((await responses.next()).value);
      };
      const call = async (name,args) => JSON.parse((await rpc('tools/call',{name,arguments:args})).result.content[0].text);
      const instructions = (await rpc('initialize',{})).result.instructions;
      assert.match(instructions,/built-in side-panel browser/);
      assert.ok(instructions.includes(`pathname ${dashboardPath}`));
      assert.equal((await call(name,{input:'text only',conversationId:randomUUID(),requestKey:randomUUID()})).dashboard,undefined);
      const project = {projectDir:state,paths:['test.txt'],ephemeral:true};
      const failed = await call(name,{...project,input:'failed',requestKey:randomUUID()});
      assert.equal(failed.status,'local_error');
      assert.equal(failed.dashboard,undefined);

      const args = {...project,input:'project',requestKey:randomUUID(),async,...(immediate ? {initialWaitMs:0} : {})};
      const first = await call(name,args);
      assert.equal(first.status,immediate ? 'running' : async ? 'done' : 'ok');
      if (async && !immediate) assert.equal(first.result.status,'ok');
      const url = new URL(first.dashboard.url);
      assert.equal(url.hostname,'127.0.0.1');
      assert.equal(url.pathname,dashboardPath);
      assert.match(url.searchParams.get('launch') ?? '',/^[a-f0-9]{64}$/);
      assert.equal((await fetch(`${url.origin}/api/logs${url.search}`)).status,401);
      assert.equal((await fetch(url,{headers:{origin:'http://example.test'},redirect:'manual'})).status,403);
      const exchange = await fetch(url,{redirect:'manual'});
      assert.equal(exchange.status,302);
      assert.equal(exchange.headers.get('location'),dashboardPath);
      const cookie = exchange.headers.get('set-cookie')!;
      assert.match(cookie,new RegExp(`^lab_page_${url.port}=[a-f0-9]{64}; HttpOnly; SameSite=Strict; Path=${dashboardPath}$`));
      const page = await fetch(url.origin + dashboardPath,{headers:{cookie:cookie.split(';')[0]}});
      assert.equal(page.status,200);
      assert.match(page.headers.get('content-security-policy') ?? '',/frame-ancestors 'none'/);
      await page.text();
      assert.equal((await fetch(url,{redirect:'manual'})).status,401);
      assert.equal((await call(name,args)).dashboard,undefined);
      finish.resolve();
      if (async) {
        const job = await call(client === 'codex' ? 'agy_job' : 'codex_job',{action:'join',jobId:first.jobId});
        assert.equal(job.result.status,'ok');
        assert.equal(job.dashboard,undefined);
      }
      assert.equal((await call(name,{...args,requestKey:randomUUID()})).dashboard,undefined);
      assert.equal((await call('open_dashboard',{})).origin,url.origin);
      const receipts = await fs.readdir(path.join(state,'requests'));
      for (const receipt of receipts) {
        assert.doesNotMatch(await fs.readFile(path.join(state,'requests',receipt),'utf8'),/127\.0\.0\.1|launch=/);
      }
    });
  }
});

test('inline async waits use one job across RPC boundaries and return early on completion', async t => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(),'bridge-inline-'));
  t.after(() => fs.rm(state,{recursive:true,force:true}));
  t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()});
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  for (const name of ['ask_codex','review_codex','ask_agy']) {
    const reverse = name === 'ask_agy';
    const input = new PassThrough(), output = new PassThrough();
    const replies = new Map<number,any>();
    createInterface({input:output}).on('line',line => {
      const msg = JSON.parse(line);
      replies.set(msg.id,msg);
    });
    const requests: any[] = [];
    let release = Promise.withResolvers<void>();
    serve(input,output,async (request,signal) => {
      requests.push({request,signal});
      await release.promise;
      return {status:'ok',answer:'complete'};
    },undefined,reverse ? 'codex' : 'antigravity',state,{autoOpenDashboard:'off'});
    let serial = 0;
    const send = (tool,args) => {
      const id = ++serial;
      input.write(JSON.stringify({jsonrpc:'2.0',id,method:'tools/call',params:{name:tool,arguments:args}})+'\n');
      return id;
    };
    const result = id => JSON.parse(replies.get(id).result.content[0].text);
    const args = {conversationId:randomUUID(),requestKey:randomUUID(),input:'fixture',async:true};
    const limit = reverse ? 290000 : 170000;
    for (const invalid of [-1,1,99,limit+1,100.1,'100',null]) {
      const id = send(name,{...args,initialWaitMs:invalid});
      await flush();
      assert.equal(replies.get(id).error.code,-32602);
    }
    const sync = send(name,{...args,async:false,initialWaitMs:0});
    await flush();
    assert.equal(replies.get(sync).error.code,-32602);
    assert.equal(requests.length,0);
    const first = send(name,args);
    await flush();
    assert.equal(requests.length,1);
    assert.equal(requests[0].request.timeoutMs,1_200_000);
    // Replay a 489s job. No call should reach the host's 300s / 180s deadline.
    let last = first;
    let remaining = 489000;
    while (remaining > limit) {
      t.mock.timers.tick(limit-1);
      await flush();
      assert.ok(!replies.has(last));
      t.mock.timers.tick(1);
      await flush();
      const running = result(last);
      assert.equal(running.status,'running');
      assert.equal(running.jobId,args.requestKey);
      assert.match(running.hostGuidance,/Follow nextAction directly/);
      assert.deepEqual(running.nextAction,{tool:reverse ? 'agy_job' : 'codex_job',
        arguments:{action:'wait',jobId:args.requestKey,conversationId:args.conversationId,waitMs:limit}});
      last = send(running.nextAction.tool,running.nextAction.arguments);
      await flush();
      remaining -= limit;
    }
    t.mock.timers.tick(remaining);
    await flush();
    assert.ok(!replies.has(last));
    release.resolve();
    await flush();
    assert.equal(result(last).status,'done');
    assert.equal(result(last).result.answer,'complete');
    assert.ok(!('hostGuidance' in result(last)));
    assert.equal(result(last).elapsedMs,489000);
    assert.equal(requests.length,1);

    release = Promise.withResolvers<void>();
    const next = {...args,requestKey:randomUUID(),ephemeral:true};
    const bounded = send(name,{...next,initialWaitMs:100});
    await flush();
    assert.ok(!replies.has(bounded));
    assert.ok(!('initialWaitMs' in requests[1].request));
    t.mock.timers.tick(100);
    await flush();
    assert.equal(result(bounded).status,'running');
    assert.match(result(bounded).hostGuidance,/Follow nextAction directly.*RPC limits.*No routine progress probes or duplicate work/);
    assert.equal(result(bounded).nextAction.arguments.action,'wait');
    const pending = send(name,next);
    await flush();
    input.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:pending}})+'\n');
    await flush();
    assert.equal(result(pending).status,'running');
    assert.equal(result(pending).hostGuidance,result(bounded).hostGuidance);
    assert.equal(requests[1].signal.aborted,false);
    const resumed = send(name,{...next,initialWaitMs:limit});
    await flush();
    release.resolve();
    await flush();
    assert.equal(result(resumed).result.answer,'complete');
    assert.equal(requests.length,2);
    input.end();
    await flush();
    output.end();
  }
});

test('MCP async jobs support bounded wait, non-destructive wait cancel, job cancel, and clean shutdown', async t => {
  const receipts = await fs.mkdtemp(path.join(os.tmpdir(),'bridge-jobs-'));
  t.after(()=>fs.rm(receipts,{recursive:true,force:true}));
  const input = new PassThrough(), output = new PassThrough();
  const pending = new Map<string, {resolve: (value: any) => void; signal: AbortSignal; req: any}>();
  const ask = async (req: any, signal: AbortSignal) => new Promise(resolve => {
    pending.set(req.input, {resolve, signal, req});
    signal.addEventListener('abort', () => resolve({status: 'cancelled', mode: req.mode ?? 'ask', runId: randomUUID()}), {once: true});
  });
  serve(input, output, ask as any, async () => ({status: 'ok'}), 'antigravity',receipts);
  const responses = createInterface({input: output})[Symbol.asyncIterator]();
  const send = (id: number | undefined, method: string, params: unknown) =>
    input.write(JSON.stringify({jsonrpc: '2.0', ...(id !== undefined ? {id} : {}), method, params}) + '\n');
  const read = async () => JSON.parse((await responses.next()).value);

  const convId = randomUUID();
  // Sync validation still blocks invalid async flag and missing write consent before creating a job
  send(1, 'tools/call', {name: 'ask_codex', arguments: {requestKey:randomUUID(),conversationId:convId,input: 'bad', async: 'yes'}});
  assert.equal((await read()).error.code, -32602);
  send(2, 'tools/call', {name: 'ask_codex', arguments: {requestKey:randomUUID(),conversationId:convId,input: 'write-without-consent', mode: 'implement', async: true}});
  const consent = await read();
  assert.equal(consent.result.isError, true);
  assert.equal(JSON.parse(consent.result.content[0].text).status, 'write_consent_required');

  // Start async job -> immediate running handle with the default timeout
  send(3, 'tools/call', {name: 'ask_codex', arguments: {requestKey:randomUUID(),conversationId:convId,input: 'job-one', mode: 'analyze', async: true, initialWaitMs:0}});
  const started = JSON.parse((await read()).result.content[0].text);
  assert.equal(started.status, 'running');
  assert.equal(started.timeoutMs, ASYNC_DEFAULT_TIMEOUT_MS);
  assert.deepEqual(started.nextAction,{tool:'codex_job',arguments:{action:'wait',jobId:started.jobId,conversationId:convId,waitMs:170000}});
  assert.equal(pending.get('job-one')?.req.timeoutMs, ASYNC_DEFAULT_TIMEOUT_MS);
  assert.equal('async' in pending.get('job-one')?.req, false);

  // Bounded wait expires without cancelling the job
  send(4, 'tools/call', {name: 'codex_job', arguments: {action: 'wait', conversationId: convId, jobId: started.jobId, waitMs: 120}});
  assert.equal(JSON.parse((await read()).result.content[0].text).status, 'running');
  assert.equal(pending.get('job-one')?.signal.aborted, false);

  // Cancelling a wait RPC call must NOT abort the background job
  send(5, 'tools/call', {name: 'codex_job', arguments: {action: 'join', conversationId: convId, jobId: started.jobId}});
  send(undefined, 'notifications/cancelled', {requestId: 5});
  assert.equal(JSON.parse((await read()).result.content[0].text).status, 'running');
  assert.equal(pending.get('job-one')?.signal.aborted, false);

  // Complete job -> wait returns full result immediately; list returns metadata only
  const sid = randomUUID(), runId = randomUUID();
  send(6, 'tools/call', {name: 'codex_job', arguments: started.nextAction.arguments});
  await new Promise(resolve => setImmediate(resolve));
  pending.get('job-one')!.resolve({status: 'ok', answer: 'secret-answer-body', sessionId: sid, runId});
  const done = JSON.parse((await read()).result.content[0].text);
  assert.equal(done.status, 'done');
  assert.equal(done.result.answer, 'secret-answer-body');
  assert.equal(done.result.sessionId, sid);

  send(7, 'tools/call', {name: 'codex_job', arguments: {action: 'list', conversationId: convId}});
  const listedRaw = (await read()).result.content[0].text;
  assert.doesNotMatch(listedRaw, /secret-answer-body|job-one/);
  const listed = JSON.parse(listedRaw);
  assert.equal(listed.scopedByConversation, true);
  assert.equal(listed.jobs.length, 1);
  assert.equal(listed.jobs[0].jobId, undefined);
  assert.equal(listed.jobs[0].resultStatus, 'ok');
  send(12, 'tools/call', {name: 'codex_job', arguments: {action: 'list'}});
  const unscoped = JSON.parse((await read()).result.content[0].text);
  assert.equal(unscoped.scopedByConversation, false);
  assert.equal(unscoped.jobs.length, 1);
  assert.equal(unscoped.jobs[0].jobId, undefined);
  assert.equal(unscoped.jobs[0].sessionId, undefined);
  assert.equal(unscoped.jobs[0].runId, undefined);
  assert.match(unscoped.hint, /conversationId/);

  // Unknown jobId returns job_not_found with isError=true
  send(8, 'tools/call', {name: 'codex_job', arguments: {action: 'status', jobId: randomUUID()}});
  const missing = await read();
  assert.equal(missing.result.isError, true);
  assert.equal(JSON.parse(missing.result.content[0].text).status, 'job_not_found');

  // Cancel running job via codex_job(action: 'cancel')
  send(9, 'tools/call', {name: 'ask_codex', arguments: {requestKey:randomUUID(),conversationId:convId,input: 'job-two', async: true, initialWaitMs:0, timeoutMs: 30000}});
  const second = JSON.parse((await read()).result.content[0].text);
  send(10, 'tools/call', {name: 'codex_job', arguments: {action: 'cancel', conversationId: convId, jobId: second.jobId}});
  const cancelled = JSON.parse((await read()).result.content[0].text);
  assert.equal(pending.get('job-two')?.signal.aborted, true);
  assert.equal(cancelled.status, 'done');
  assert.equal(cancelled.result.status, 'cancelled');

  // Closing MCP transport aborts any still-running background job
  send(11, 'tools/call', {name: 'ask_codex', arguments: {requestKey:randomUUID(),conversationId:convId,input: 'job-three', async: true, initialWaitMs:0}});
  await read();
  assert.equal(pending.get('job-three')?.signal.aborted, false);
  input.end();
  output.end();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(pending.get('job-three')?.signal.aborted, true);
});

test('Codex MCP surface supports symmetric ask_agy async jobs via agy_job', async t => {
  const receipts = await fs.mkdtemp(path.join(os.tmpdir(),'bridge-jobs-'));
  t.after(()=>fs.rm(receipts,{recursive:true,force:true}));
  const input = new PassThrough(), output = new PassThrough();
  const ask = async (_req: any, _signal: AbortSignal, _rt: any, provider: string) => ({status: 'ok', answer: 'from-' + provider});
  serve(input, output, ask as any, async () => ({status: 'ok'}), 'codex',receipts);
  const responses = createInterface({input: output})[Symbol.asyncIterator]();
  const send = (id: number, method: string, params: unknown) =>
    input.write(JSON.stringify({jsonrpc: '2.0', id, method, params}) + '\n');
  const read = async () => JSON.parse((await responses.next()).value);

  const convId = randomUUID();
  send(1, 'tools/call', {name: 'ask_agy', arguments: {requestKey:randomUUID(),conversationId:convId,input: 'analyze module', async: true, initialWaitMs:0}});
  const started = JSON.parse((await read()).result.content[0].text);
  assert.equal(started.status, 'running');
  assert.equal(started.provider, 'agy');
  assert.deepEqual(started.nextAction,{tool:'agy_job',arguments:{action:'wait',jobId:started.jobId,conversationId:convId,waitMs:290000}});
  send(2, 'tools/call', {name: 'agy_job', arguments: {action: 'join', conversationId: convId, jobId: started.jobId}});
  const done = JSON.parse((await read()).result.content[0].text);
  assert.equal(done.status, 'done');
  assert.equal(done.result.answer, 'from-agy');
  input.end();
  output.end();
});

test('a lost response, another worker and a restart never dispatch the same key again', async t => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(),'bridge-recovery-'));
  t.after(()=>fs.rm(state,{recursive:true,force:true}));
  for (const provider of ['codex','agy'] as const) {
    const original = new JobManager(state), restarted = new JobManager(state);
    const key = randomUUID(), sessionId = randomUUID();
    let calls = 0, release;
    const run = async () => {calls++; await new Promise(resolve=>{release=resolve;}); return {status:'ok',sessionId,answer:'private answer'};};
    const start = (manager,signature='private input') => manager.start(provider,'ask',1000,run,key,signature);
    assert.equal(start(original).jobId,key);
    await Promise.resolve();
    assert.equal(start(original).status,'running');
    assert.equal(start(original,'different task').status,'request_key_conflict');
    assert.equal(start(restarted).status,'recovery_only');
    release();
    assert.equal((await original.handle({action:'join',jobId:key},provider)).result.answer,'private answer');
    assert.equal(start(original).status,'done');
    assert.equal(start(restarted).sessionId,sessionId);
    assert.equal((await restarted.handle({action:'status',jobId:key},provider)).resultStatus,'ok');
    assert.equal(calls,1);
    for(const name of await fs.readdir(path.join(state,'requests')))
      assert.doesNotMatch(await fs.readFile(path.join(state,'requests',name),'utf8'),/private/);
  }
  // Corrupted .done receipt recovers gracefully, missing reservation returns conflict, and providers do not collide in memory.
  const corruptedKey = randomUUID();
  await fs.writeFile(path.join(state, 'requests', 'codex-' + corruptedKey + '.done'), '{truncated');
  const mgr = new JobManager(state);
  assert.deepEqual(await mgr.handle({action: 'status', jobId: corruptedKey}, 'codex'), {status: 'recovery_only', jobId: corruptedKey});
  assert.equal(mgr.start('codex', 'ask', 1000, async () => ({status: 'ok'}), corruptedKey, 'sig').status, 'request_key_conflict');
  const sharedKey = randomUUID();
  assert.equal(mgr.start('codex', 'ask', 1000, async () => ({status: 'ok', answer: 'from-codex'}), sharedKey, 'sig').status, 'running');
  assert.equal(mgr.start('agy', 'ask', 1000, async () => ({status: 'ok', answer: 'from-agy'}), sharedKey, 'sig').status, 'running');
  assert.equal((await mgr.handle({action: 'join', jobId: sharedKey}, 'codex')).result.answer, 'from-codex');
  assert.equal((await mgr.handle({action: 'join', jobId: sharedKey}, 'agy')).result.answer, 'from-agy');
});

test('shared MCP process isolates jobs by conversationId, offers per-conversation dashboard links, and scopes readOnlyHint', async t => {
  for (const client of ['antigravity', 'codex'] as const) {
    const state = await fs.mkdtemp(path.join(os.tmpdir(), `bridge-shared-${client}-`));
    const input = new PassThrough(), output = new PassThrough();
    const pending = new Map<string, {resolve: (value: any) => void; signal: AbortSignal}>();
    t.after(async () => {
      for (const item of pending.values()) item.resolve({status: 'cancelled'});
      input.end();
      output.end();
      await fs.rm(state, {recursive: true, force: true});
    });
    const askTool = client === 'codex' ? 'ask_agy' : 'ask_codex';
    const jobTool = client === 'codex' ? 'agy_job' : 'codex_job';
    serve(input, output, async (req, signal) => {
      if (req.input.startsWith('hold-')) {
        return await new Promise(resolve => {
          pending.set(req.input, {resolve, signal});
          signal.addEventListener('abort', () => resolve({status: 'cancelled'}), {once: true});
        });
      }
      return {status: 'ok', answer: 'ans:' + req.input, sessionId: randomUUID(), runId: randomUUID()};
    }, async () => ({status: 'ok'}), client, state);
    const responses = createInterface({input: output})[Symbol.asyncIterator]();
    let id = 0;
    const rpc = async (method: string, params: unknown) => {
      input.write(JSON.stringify({jsonrpc: '2.0', id: ++id, method, params}) + '\n');
      return JSON.parse((await responses.next()).value);
    };
    const call = async (name: string, args: unknown) => JSON.parse((await rpc('tools/call', {name, arguments: args})).result.content[0].text);

    // Starting the dashboard and issuing launch tickets have side effects.
    const tools = (await rpc('tools/list', {})).result.tools;
    const dashTool = tools.find((tool: any) => tool.name === 'open_dashboard');
    assert.equal(dashTool.annotations, undefined);
    for (const tool of tools.filter((t: any) => t.name !== 'open_dashboard')) {
      assert.notEqual(tool.annotations?.readOnlyHint, true);
    }

    const convA = randomUUID(), convB = randomUUID();
    const jobA = await call(askTool, {requestKey: randomUUID(), conversationId: convA, projectDir: state, paths: ['a.txt'], input: 'hold-A', async: true, initialWaitMs: 0});
    assert.equal(jobA.status, 'running');
    assert.ok(jobA.dashboard?.url);
    // Second call in convA does not re-offer dashboard; first project call in convB DOES get its own dashboard offer.
    const a2 = await call(askTool, {requestKey: randomUUID(), conversationId: convA, projectDir: state, paths: ['a.txt'], input: 'fast-A'});
    assert.equal(a2.dashboard, undefined);
    const b1 = await call(askTool, {requestKey: randomUUID(), conversationId: convB, projectDir: state, paths: ['a.txt'], input: 'fast-B'});
    assert.ok(b1.dashboard?.url);

    // Unscoped list hides jobIds; scoped lists also hide IDs even if another conversation UUID is known.
    const unscoped = await call(jobTool, {action: 'list'});
    assert.equal(unscoped.scopedByConversation, false);
    assert.equal(unscoped.jobs.length, 3);
    assert.ok(unscoped.jobs.every((item: any) => item.jobId === undefined && item.sessionId === undefined && item.runId === undefined));
    const listA = await call(jobTool, {action: 'list', conversationId: convA});
    assert.equal(listA.jobs.length, 2);
    const listB = await call(jobTool, {action: 'list', conversationId: convB});
    assert.equal(listB.jobs.length, 1);
    assert.ok([...listA.jobs,...listB.jobs].every(item => !item.jobId && !item.sessionId && !item.runId));
    assert.equal(jobA.nextAction.arguments.conversationId, convA);
    const provider = client === 'codex' ? 'agy' : 'codex';
    const restarted = new JobManager(state);
    for (const conversationId of [undefined, convB]) {
      for (const action of ['status','wait','join','cancel'] as const) {
        const query = {action, jobId: jobA.jobId, conversationId};
        assert.equal((await call(jobTool, query)).status, 'job_not_found');
        assert.equal((await restarted.handle(query, provider)).status, 'job_not_found');
      }
    }
    assert.equal((await restarted.handle({action:'status',jobId:jobA.jobId,conversationId:convA},provider)).status,'recovery_only');

    // Cross-conversation status/cancel with a mismatched conversationId fails closed without aborting A's job.
    assert.equal((await call(jobTool, {action: 'status', jobId: jobA.jobId, conversationId: convB})).status, 'job_not_found');
    assert.equal((await call(jobTool, {action: 'cancel', jobId: jobA.jobId, conversationId: convB})).status, 'job_not_found');
    assert.equal(pending.get('hold-A')?.signal.aborted, false);

    // Completing jobA allows convA to inspect it, while cross-process recovery still enforces conversationId ownership.
    pending.get('hold-A')!.resolve({status: 'ok', answer: 'secret-A', sessionId: randomUUID(), runId: randomUUID()});
    const doneA = await call(jobTool, {action: 'join', jobId: jobA.jobId, conversationId: convA});
    assert.equal(doneA.result.answer, 'secret-A');
    assert.equal((await restarted.handle({action:'status',jobId:jobA.jobId}, provider)).status, 'job_not_found');
    assert.equal((await restarted.handle({action: 'status', jobId: jobA.jobId, conversationId: convB}, provider)).status, 'job_not_found');
    const recovered = await restarted.handle({action: 'status', jobId: jobA.jobId, conversationId: convA}, provider);
    assert.equal(recovered.status, 'recovery_only');
    assert.ok(!('conversationId' in recovered));
    const file = path.join(state,'requests',provider+'-'+jobA.jobId);
    await fs.unlink(file);
    assert.equal(restarted.start(provider,'ask',1000,async () => {throw Error('unexpected replay');},
      jobA.jobId,'different owner',convB).status,'request_key_conflict');
    const legacy = randomUUID();
    await fs.writeFile(path.join(state,'requests',provider+'-'+legacy+'.done'),JSON.stringify({resultStatus:'ok'}));
    assert.equal((await restarted.handle({action:'status',jobId:legacy},provider)).status,'recovery_only');
  }
});

test('direct JobManager UUID case and EEXIST ownership conflicts match MCP semantics', async t => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(),'agydex-owner-'));
  t.after(()=>fs.rm(state,{recursive:true,force:true}));
  for (const provider of ['agy','codex'] as const) {
    const jobs = new JobManager(state), owner = randomUUID(), key = randomUUID();
    const query = {jobId:key.toUpperCase(),conversationId:owner.toUpperCase()};
    const run = async () => ({status:'ok'});
    jobs.start(provider,'ask',1000,run,key,'signature',owner);
    assert.equal((await jobs.handle({action:'list',conversationId:query.conversationId},provider)).jobs.length,1);
    assert.equal((await jobs.handle({action:'join',...query},provider)).status,'done');
    assert.equal((await new JobManager(state).handle({action:'status',...query},provider)).status,'recovery_only');

    const racing = randomUUID(), file = path.join(state,'requests',provider+'-'+racing);
    const original = nodeFs.writeFileSync;
    const mock = t.mock.method(nodeFs,'writeFileSync',(target,data,options)=>{
      if (target === file) {
        original(file,data);
        original(file+'.done',JSON.stringify({conversationId:randomUUID()}));
      }
      return original(target,data,options);
    });
    try {
      syncBuiltinESMExports();
      assert.equal(jobs.start(provider,'ask',1000,run,racing,'signature',owner).status,'request_key_conflict');
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  }
});
