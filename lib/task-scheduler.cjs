const {MAX_WAIT_SECONDS}=require('./exception-policy.cjs');
const reconcilePhases=new Set(['queued','preparing_command','command_pending','testing','pause_pending','resume_pending','reconcile_pending']);

const milliseconds=seconds=>Math.min(MAX_WAIT_SECONDS*1000,Math.max(0,Math.ceil(Number(seconds)*1000)));
function inspectionIntervalSeconds(settings){
  const inspection=settings?.goalInspection;
  if(!inspection?.enabled)return null;
  if(inspection.intervalMode==='independent')return Math.min(MAX_WAIT_SECONDS,Number(inspection.intervalSeconds));
  return Math.min(MAX_WAIT_SECONDS,Number(settings.scanIntervalSeconds)*Number(inspection.scanMultiplier));
}
function deadline(value){
  if(value instanceof Date)return value.getTime();
  if(typeof value==='number'&&Number.isFinite(value))return value;
  if(typeof value==='string'){const parsed=Date.parse(value);if(Number.isFinite(parsed))return parsed;}
  return null;
}
function taskKey(task){return task.jobKey||task.taskFile||[task.sourceThreadId,task.interruptionId,task.inspectionCycle].filter(Boolean).join(':');}

class TaskScheduler {
  constructor({config,scan,inspect,retry,listTasks,now=Date.now,setTimeout=globalThis.setTimeout,clearTimeout=globalThis.clearTimeout,onError=()=>{}}={}){
    if(typeof config!=='function')throw new TypeError('scheduler_config_required');
    this.config=config;this.scan=scan;this.inspect=inspect;this.retry=retry;this.listTasks=listTasks||(()=>[]);this.now=now;this.setTimeout=setTimeout;this.clearTimeout=clearTimeout;this.onError=onError;
    this.started=false;this.stopped=true;this.running=false;this.wakePending=false;this.timer=null;this.scanDueAt=null;this.inspectionDueAt=null;this.retryClaims=new Map();this.retryBlockedUntil=null;this.settingsFingerprint=null;
  }
  fingerprint(settings){return JSON.stringify({enabled:settings.enabled,scanEnabled:settings.scanEnabled,scanIntervalSeconds:settings.scanIntervalSeconds,goalInspection:settings.goalInspection});}
  inspectionPeriod(settings){return typeof this.inspect==='function'?inspectionIntervalSeconds(settings):null;}
  syncSettings(settings,{initial=false}={}){
    const fingerprint=this.fingerprint(settings);if(fingerprint===this.settingsFingerprint)return false;
    this.settingsFingerprint=fingerprint;const now=this.now(),inspection=this.inspectionPeriod(settings);
    this.scanDueAt=settings.enabled&&settings.scanEnabled?(initial?now:now+milliseconds(settings.scanIntervalSeconds)):null;
    this.inspectionDueAt=settings.enabled&&inspection!==null?now+milliseconds(inspection):null;
    return true;
  }
  start({immediate=true}={}){
    if(this.started)return this.running?this.currentRun:Promise.resolve();
    this.started=true;this.stopped=false;const settings=this.config();this.syncSettings(settings,{initial:true});
    if(!immediate&&this.scanDueAt!==null)this.scanDueAt=this.now()+milliseconds(settings.scanIntervalSeconds);
    if(immediate)return this.runDue();
    this.arm();return Promise.resolve();
  }
  stop(){this.stopped=true;this.started=false;this.wakePending=false;if(this.timer){this.clearTimeout(this.timer);this.timer=null;}}
  refresh(){
    if(!this.started||this.stopped)return;
    this.syncSettings(this.config());this.arm();
  }
  wake(){
    if(!this.started||this.stopped)return;
    if(this.running){this.wakePending=true;return;}
    if(this.timer){this.clearTimeout(this.timer);this.timer=null;}
    const settings=this.config();this.syncSettings(settings);if(settings.enabled&&settings.scanEnabled)this.scanDueAt=this.now();
    this.timer=this.setTimeout(()=>{this.timer=null;this.runDue().catch(error=>this.fail(error));},0);
  }
  fail(error){try{this.onError(error);}catch{}this.arm();}
  async runDue(){
    if(!this.started||this.stopped)return;
    if(this.running){this.wakePending=true;return this.currentRun;}
    this.running=true;
    this.currentRun=(async()=>{
      const startedAt=this.now();
      try {
        let settings=this.config();this.syncSettings(settings);let now=this.now();
        if(!settings.enabled){this.scanDueAt=null;this.inspectionDueAt=null;return;}
        if(settings.scanEnabled&&this.scanDueAt!==null&&this.scanDueAt<=now){
          if(typeof this.scan==='function')await this.scan();
          settings=this.config();const interval=milliseconds(settings.scanIntervalSeconds),end=this.now();this.scanDueAt=settings.enabled&&settings.scanEnabled?(Math.max(this.scanDueAt,startedAt+interval)<=end?end+interval:Math.max(this.scanDueAt,startedAt+interval)):null;
        } else if(!settings.scanEnabled)this.scanDueAt=null;
        settings=this.config();this.syncSettings(settings);now=this.now();const retryState=this.retryState(now);
        if(settings.enabled&&retryState.due.length&&typeof this.retry==='function'){
          try{await this.retry(retryState.due);this.retryBlockedUntil=null;}
          catch(error){this.retryBlockedUntil=this.now()+milliseconds(this.config().scanIntervalSeconds);throw error;}
          for(const task of retryState.due)this.retryClaims.set(taskKey(task),this.retrySignature(task));
        }
        settings=this.config();this.syncSettings(settings);const inspection=this.inspectionPeriod(settings);
        if(inspection===null||!settings.enabled)this.inspectionDueAt=null;
        else if(this.inspectionDueAt!==null&&this.inspectionDueAt<=this.now()){
          if(typeof this.inspect==='function')await this.inspect();
          const end=this.now(),period=milliseconds(inspection),base=Math.max(this.inspectionDueAt,startedAt+period);this.inspectionDueAt=base<=end?end+period:base;
        }
      } finally {
        this.running=false;this.currentRun=null;
        if(!this.stopped){if(this.wakePending){this.wakePending=false;if(this.timer)this.clearTimeout(this.timer);this.timer=this.setTimeout(()=>{this.timer=null;this.runDue().catch(error=>this.fail(error));},0);}else this.arm();}
      }
    })();
    try{return await this.currentRun;}catch(error){this.fail(error);throw error;}
  }
  retrySignature(task){return [task.updatedAt||'',task.nextAttemptAt||'',task.phase||''].join('|');}
  retryState(now){
    const due=[],future=[];
    let tasks=[];try{tasks=this.listTasks()||[];}catch(error){try{this.onError(error);}catch{}return {due,future};}
    for(const task of tasks){if(['resolved','superseded','manual_review'].includes(task.phase))continue;const at=deadline(task.nextAttemptAt)??(reconcilePhases.has(task.phase)?now:null);if(at===null)continue;const key=taskKey(task),signature=this.retrySignature(task);if(this.retryClaims.get(key)===signature)continue;if(at<=now){if(this.retryBlockedUntil!==null&&this.retryBlockedUntil>now)future.push(this.retryBlockedUntil);else due.push(task);}else future.push(at);}
    due.sort((a,b)=>(deadline(a.nextAttemptAt)-deadline(b.nextAttemptAt))||taskKey(a).localeCompare(taskKey(b)));
    return {due,future};
  }
  arm(){
    if(!this.started||this.stopped||this.running)return;
    if(this.timer)this.clearTimeout(this.timer);
    const now=this.now(),settings=this.config(),state=this.retryState(now),deadlines=[];
    if(settings.enabled&&settings.scanEnabled&&this.scanDueAt!==null)deadlines.push(this.scanDueAt);
    const inspection=this.inspectionPeriod(settings);if(settings.enabled&&inspection!==null&&this.inspectionDueAt!==null)deadlines.push(this.inspectionDueAt);
    if(settings.enabled){deadlines.push(...state.future);if(state.due.length&&typeof this.retry==='function')deadlines.push(now);}if(!deadlines.length){this.timer=null;return;}
    const next=Math.min(...deadlines),delay=Math.min(MAX_WAIT_SECONDS*1000,Math.max(0,Math.ceil(next-now)));
    this.timer=this.setTimeout(()=>{this.timer=null;this.runDue().catch(error=>this.fail(error));},delay);
  }
}

class RecoveryQueue {
  constructor({execute,onError=()=>{}}){this.execute=execute;this.onError=onError;this.pending=new Map();this.active=null;this.current=null;this.stopped=false;}
  get size(){return this.pending.size+(this.active?1:0);}
  enqueue(jobs){
    if(this.stopped)return false;
    for(const job of jobs)if(job.jobKey&&job.jobKey!==this.active?.jobKey&&!this.pending.has(job.jobKey))this.pending.set(job.jobKey,job);
    if(!this.current&&this.pending.size)this.current=Promise.resolve().then(async()=>{
      try{while(!this.stopped&&this.pending.size){
        const job=[...this.pending.values()].sort((a,b)=>(deadline(a.dueAt)??0)-(deadline(b.dueAt)??0))[0];this.pending.delete(job.jobKey);this.active=job;
        try{await this.execute(job);}catch(error){try{this.onError(error,job);}catch{}}finally{this.active=null;}
      }}finally{this.current=null;}
    });
    return true;
  }
  async idle(){await this.current;}
  async stop(){this.stopped=true;this.pending.clear();await this.idle();}
}

module.exports={TaskScheduler,RecoveryQueue,inspectionIntervalSeconds,deadline};
