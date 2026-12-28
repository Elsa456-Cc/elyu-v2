// Single process, fixed stage order. Cancellation is cooperative: we never
// release the tick lock, close SQLite, or advance to another stage over an
// outstanding operation that still owns the database/push/billing sequence.
export const SCHEDULER_TIMEOUT_MS=Object.freeze({habits:30_000,checkin:45_000,proactive:120_000});
const ORDER=Object.keys(SCHEDULER_TIMEOUT_MS);

export function createBackgroundScheduler(tasks,{logger=console,timeoutMs=SCHEDULER_TIMEOUT_MS}={}){
 for(const name of ORDER)if(typeof tasks[name]!=='function'||!Number.isSafeInteger(timeoutMs[name])||timeoutMs[name]<1||timeoutMs[name]>120_000)throw Error('SCHEDULER_INVALID_CONFIG');
 let pending=null,stopped=false,controller=null;
 const report=(stage,code)=>{try{logger.warn?.('Elyu background scheduler',{stage,code})}catch{/* Logging must not stop other stages. */}};
 const run=async()=>{
  const result={};
  for(const name of ORDER){
   if(stopped){result[name]={skipped:'closed'};continue;}
   const stageController=new AbortController();controller=stageController;const {signal}=stageController;
   const deadline=setTimeout(()=>stageController.abort(new DOMException('Scheduler stage deadline','TimeoutError')),timeoutMs[name]);
   try{
    const output=await tasks[name](signal);
    if(signal.aborted){
     const code=stopped?'SCHEDULER_STOPPED':'SCHEDULER_TIMEOUT';
     report(name,code);result[name]={error:code};
    }else {
     if(Number.isSafeInteger(output?.errors)&&output.errors>0)report(name,'SCHEDULER_PARTIAL_FAILURE');
     result[name]=output;
    }
   }catch{
    const code=stopped?'SCHEDULER_STOPPED':signal.aborted?'SCHEDULER_TIMEOUT':'SCHEDULER_FAILED';
    report(name,code);result[name]={error:code};
   }finally{clearTimeout(deadline);controller=null;}
  }
  return result;
 };
 const tick=()=>{
  if(stopped)return Promise.resolve({skipped:'closed'});
  if(pending)return Promise.resolve({skipped:'busy'});
  pending=Promise.resolve().then(run).finally(()=>{pending=null;});
  return pending;
 };
 const stop=async()=>{stopped=true;controller?.abort(new DOMException('Scheduler stopped','AbortError'));await pending;};
 return {tick,stop};
}
