// Acknowledging the RPC only starts the job. Require a matching native completion.
export async function compactCodex(client,threadId:string,dispatch:()=>void,started:(id:string)=>void){
  let turn:string|undefined,confirmed=false;
  const done=new Promise<boolean>(resolve=>{
    client.onEvent=(method,p)=>{
      if(p?.threadId!==threadId)return;
      if(method==='turn/started'&&p.turn?.id&&!turn){
        turn=p.turn.id;
        started(turn!);
      }
      if(!turn)return;
      if(p.turnId===turn&&(method==='thread/compacted'||
          (method==='item/completed'&&p.item?.type==='contextCompaction')))confirmed=true;
      if(method==='turn/completed'&&p.turn?.id===turn)
        resolve(p.turn.status==='completed'&&(confirmed||p.turn.items?.some(i=>i.type==='contextCompaction')));
    };
  });
  dispatch();
  await client.request('thread/compact/start',{threadId});
  return {sessionId:threadId,commands:[],status:await done?'ok':'compact_unconfirmed'};
}
