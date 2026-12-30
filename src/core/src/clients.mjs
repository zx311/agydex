import {tmpdir,homedir} from 'node:os';
import {join,isAbsolute} from 'node:path';
import {mkdir} from 'node:fs/promises';
import {AppTransport} from './adapters/app-transport.ts';
import {codexContextArgs} from './adapters/codex-options.ts';
import {homeMask,isolatedCommand} from './adapters/linux-home.ts';
import {findCodex,findAgy} from './config.ts';
import {childEnv,run} from './runner.ts';

import {AcpTransport,acpSettings} from './adapters/agy-acp.ts';
const levels=/^(none|minimal|low|medium|high|xhigh|max|ultra|persistent)$/;
export function geminiList(text){
  const models={};
  for(const line of text.split('\n')){
    const id=line.split(/\s/)[0];
    const match=/^(gemini-[\w.-]+)-(\w+)$/.exec(id);
    if(match&&levels.test(match[2])) (models[match[1]]??=[]).push(match[2]);
  }
  return models;
}
export function geminiUsage(text){
  const quota={};
  for(const line of text.split('\n')){
    const [group,label,pct,reset]=line.trim().split('\t');
    if(group!=='Gemini Models'||!/^\d{1,3}%$/.test(pct)||parseInt(pct)>100)continue;
    const key=label==='Weekly Limit Remaining'?'week':label==='Five Hour Limit Remaining'?'five':null;
    if(key)quota[key]={left:parseInt(pct),reset:Date.parse(reset)||null};
  }
  return quota;
}
export function codexUsage(limits){
  const quota={};
  for(const w of [limits?.primary,limits?.secondary]){
    if(!Number.isFinite(w?.usedPercent)||w.usedPercent<0||w.usedPercent>100)continue;
    const key=w.windowDurationMins===300?'five':w.windowDurationMins===10080?'week':null;
    if(key)quota[key]={left:100-w.usedPercent,reset:w.resetsAt*1000||null};
  }
  return quota;
}
async function withCodex(home=join(homedir(),'.codex'),read){
  if(!isAbsolute(home))throw Error('invalid_app_server_home');
  const mask=await homeMask(home,{ignoreConfig:false,ignoreRules:false});
  const [exe,args]=isolatedCommand(mask,await findCodex({}),['app-server','--stdio',...codexContextArgs]);
  const client=new AppTransport(exe,args,tmpdir(),{...childEnv('core-status'),CODEX_HOME:home});
  try{
    return await client.bounded(Date.now()+15000,undefined,async()=>{
      await client.request('initialize',{clientInfo:{name:'agydex-core',version:'0.2.1'}});
      client.notify('initialized');
      return read(client);
    });
  }finally{await client.close();}
}
export async function codexStatus(discover=true,{appServerHome}={}){
  return withCodex(appServerHome,async client=>{
    const quota=codexUsage((await client.request('account/rateLimits/read',{})).rateLimits);
    const models={};
    if(discover){
      const list=await client.request('model/list',{limit:100,includeHidden:false});
      for(const m of list.data){
        const choices=m.supportedReasoningEfforts.map(x=>x.reasoningEffort).filter(x=>levels.test(x));
        if(/^gpt-[\w.-]+$/.test(m.id)&&choices.length)models[m.id]=choices;
      }
    }
    return {quota,models};
  });
}
export async function agyStatus(discover=true){
  const exe=await findAgy({});
  async function read(cmd){
    const r=await run(exe,[cmd],'',tmpdir(),{...childEnv('core-status'),AGY_CLI_DISABLE_AUTO_UPDATE:'true'},20000);
    if(r.exitCode||r.reason)throw Error(r.reason==='timed_out'?'agy_status_timed_out':'agy_status');
    return r.stdout;
  }
  const [usage,models]=await Promise.all([read('usage'),discover?read('models'):'']);
  return {quota:geminiUsage(usage),models:geminiList(models)};
}

const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export function codexMessages(thread,id){
  if(thread?.id!==id)throw Error('mismatch');
  const messages=[];
  for(const turn of thread.turns){
    for(const item of turn.items){
      if(item.type==='userMessage'){
        const text=item.content.filter(c=>c.type==='text'&&typeof c.text==='string').map(c=>c.text).join('\n');
        if(text)messages.push({role:'user',text});
      }
      if(item.type==='agentMessage'&&typeof item.text==='string')messages.push({role:'assistant',text:item.text});
    }
  }
  return messages;
}
export function receive(messages,id,params){
  if(params?.sessionId!==id)return;
  const u=params.update;
  const role=u?.sessionUpdate==='user_message_chunk'?'user':u?.sessionUpdate==='agent_message_chunk'?'assistant':null;
  if(!role||u.content?.type!=='text'||typeof u.content.text!=='string')return;
  if(messages.at(-1)?.role===role)messages.at(-1).text+=u.content.text;
  else messages.push({role,text:u.content.text});
}

export async function nativeTranscript(state,provider,id,{appServerHome}={}){
  if(!uuid.test(id))throw Error('invalid session');
  if(provider==='codex')return withCodex(appServerHome,async client=>{
    const result=await client.request('thread/read',{threadId:id,includeTurns:true});
    return codexMessages(result.thread,id);
  });
  if(provider!=='agy')throw Error('invalid provider');
  await mkdir(join(state,'empty-workspace'),{recursive:true,mode:0o700});
  const args=['--settings',acpSettings(),'--no-server','acp','--stdio','--sandbox','--include-default-customizations=false'];
  const client=new AcpTransport(await findAgy({}),args,tmpdir(),{...childEnv('core-history'),AGY_CLI_DISABLE_AUTO_UPDATE:'true'});
  try{
    return await client.bounded(Date.now()+15000,undefined,async()=>{
      await client.request('initialize',{protocolVersion:1,clientCapabilities:{fs:{readTextFile:false,writeTextFile:false},terminal:false},
        clientInfo:{name:'agydex-core',version:'0.2.1'}});
      const messages=[];
      client.onUpdate=p=>receive(messages,id,p);
      const result=await client.request('session/load',{sessionId:id,cwd:join(state,'empty-workspace'),mcpServers:[]});
      if(result?.sessionId!==id)throw Error('mismatch');
      return messages;
    });
  }finally{await client.close();}
}
export async function removeNative(provider,id,{WebSocket,appServerHome}={}){
  if(!uuid.test(id))throw Error('bad_session');
  if(provider==='codex'){
    return withCodex(appServerHome,async client=>{
      const params={threadId:id};
      const {thread}=await client.request('thread/read',{...params,includeTurns:false});
      if(thread.id!==id)throw Error('wrong_session');
      try { await client.request('thread/delete',params); }
      catch (error) {
        if(appServerHome||error.message!=='thread_writer_busy'||!WebSocket||process.platform!=='linux')throw error;
        await deleteIdleThread(WebSocket,id);
      }
    });
  }
  if(provider!=='agy')throw Error('bad_provider');
  const exe=await findAgy({});
  const clean=flag=>run(exe,['conversations','clean',flag,id],'',tmpdir(),
    {...childEnv('core-history'),AGY_CLI_DISABLE_AUTO_UPDATE:'true'},12000);
  const preview=await clean('--dry-run');
  if(preview.reason||preview.exitCode!==0||!/^Matched 1 conversation\b/m.test(preview.stdout)||
      !preview.stdout.split('\n').some(line=>line.trim().split(/\s+/)[0]===id))throw Error('unconfirmed');
  const done=await clean('--yes');
  if(done.reason||done.exitCode!==0)throw Error('clean_failed');
}

// Only the daemon holding the writer can delete an idle, loaded thread.
export function deleteIdleThread(WebSocket,threadId){
  const socket=join(homedir(),'.codex','app-server-control','app-server-control.sock');
  return new Promise((resolve,reject)=>{
    const ws=new WebSocket('ws+unix:'+socket+':/',{maxPayload:8*1024*1024,perMessageDeflate:false});
    let step=0,done=false;
    const finish=error=>{
      if(done)return;
      done=true;
      clearTimeout(timer);
      ws.terminate();
      if(error)reject(Error(error));
      else resolve();
    };
    const fail=()=>finish(step<3?'thread_writer_busy':'delete_unconfirmed');
    const timer=setTimeout(fail,5000);
    const send=(method,params)=>ws.send(JSON.stringify({id:++step,method,params}));
    ws.on('error',fail);
    ws.on('close',fail);
    ws.on('open',()=>send('initialize',{clientInfo:{name:'agydex-core',version:'0.2.1'}}));
    ws.on('message',data=>{
      if(done)return;
      try{
        const msg=JSON.parse(data);
        if(msg.method||msg.id!==step)return;
        if(msg.error||!msg.result)return fail();
        if(step===1)return send('thread/read',{threadId,includeTurns:false});
        if(step===2){
          const t=msg.result.thread;
          if(t?.id!==threadId||t.status?.type!=='idle')return fail();
          return send('thread/delete',{threadId});
        }
        if(step===3)finish();
      }catch{fail();}
    });
  });
}
