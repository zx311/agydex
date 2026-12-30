import {matchesOpenedFile} from '../projects.ts';
import {closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync} from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const count = (n:unknown) => Number.isSafeInteger(n) && Number(n)>=0;

// The CLI owns this private log. Only accept complete, attributable turns.
export function transcriptMeter(id:string, home=os.homedir(),denied?:(onlyReads:boolean)=>void) {
  if(!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id))return;
  try {
    // Permit a linked home or CLI store, never a redirect inside the store.
    const store=realpathSync(path.join(home,'.gemini'));
    const file=path.join(store,'antigravity-cli','brain',id,'.system_generated','logs','transcript_full.jsonl');
    const before=lstatSync(file,{throwIfNoEntry:false});
    if(before && !before.isFile())return;
    const offset=before?.size??0;
    return (prompts:string[],context?:number,compact=false)=>{
      try {
        if((!compact&&!count(context))||path.relative(realpathSync(file),file))return;
        const current=lstatSync(file);
        if(!current.isFile()||(before&&(before.dev!==current.dev||before.ino!==current.ino)))return;
        const fd=openSync(file,'r');
        try {
          const stat=fstatSync(fd), length=stat.size-offset;
          if(!matchesOpenedFile(current,stat)||length<=0||length>8*1024*1024)return;
          const data=Buffer.alloc(length);
          if(readSync(fd,data,0,length,offset)!==length||data.at(-1)!==10)return;
          if(compact){
            const rows=data.toString('utf8').trimEnd().split('\n').map(line=>JSON.parse(line));
            const meaningful=rows.filter(row=>row.type!=='SYSTEM_MESSAGE');
            if(meaningful.length===2&&meaningful[0].type==='USER_INPUT'&&
               meaningful[0].content?.replace(/\r\n/g,'\n').startsWith('<USER_REQUEST>\n/compact\n</USER_REQUEST>')&&
               meaningful[1].type==='CHECKPOINT'&&meaningful[1].status==='DONE')return true;
            return;
          }
          return aggregate(data.toString('utf8'),prompts,context!,denied);
        } finally { closeSync(fd); }
      } catch { return; }
    };
  } catch { return; }
}

function aggregate(data:string,prompts:string[],context:number,denied?:(onlyReads:boolean)=>void){
  let failures=0, reads=0,onlyReads=true;
  const seen=new Map<string,string>();
  let inputTokens=0,cachedInputTokens=0,outputTokens=0,index=0,last=0;
  for(const line of data.trimEnd().split('\n')){
    const row=JSON.parse(line);
    if(row.type==='USER_INPUT'){
      const prompt=prompts[index++];
      if(!prompt||!row.content?.replace(/\r\n/g,'\n').includes('<USER_REQUEST>\n'+prompt.replace(/\r\n/g,'\n')+'\n</USER_REQUEST>'))return;
      last=0;
      continue;
    }
    if(row.type==='GENERIC' && row.status==='ERROR'){
      if (index && typeof row.error==='string' && /^permission check failed for /.test(row.error)) failures++;
      else onlyReads=false;
    }
    if(row.type==='SYSTEM_MESSAGE'||row.type==='GENERIC')continue;
    if(!index||row.type!=='PLANNER_RESPONSE'||row.status!=='DONE')return;
    if (!Array.isArray(row.tool_calls) || !row.tool_calls.length ||
        !row.tool_calls.every(call=>['read_file','view_file','list_dir'].includes(call?.name))) onlyReads=false;
    else reads+=row.tool_calls.length;
    const {input_tokens:uncached,cache_read_tokens:cached,output_tokens:output,response_id:id}=row;
    if(typeof id!=='string'||!id||![uncached,cached,output].every(count))return;
    const key=[uncached,cached,output].join('/');
    if(seen.has(id)){
      if(seen.get(id)!==key)return;
      continue;
    }
    seen.set(id,key);
    inputTokens+=uncached+cached;
    cachedInputTokens+=cached;
    outputTokens+=output;
    last=uncached+cached+output;
  }
  if(!last||last!==context||index!==prompts.length||!count(inputTokens+outputTokens))return;
  if (failures) denied?.(onlyReads && reads>0);
  return {inputTokens,cachedInputTokens,outputTokens,modelCalls:seen.size};
}
