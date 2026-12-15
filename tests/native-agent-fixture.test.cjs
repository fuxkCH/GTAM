const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {prepareAgent}=require('./fixtures/native-agent-actions.cjs');

for(const inspectGoalControl of [false,true]){
 test(`native Agent diagnostic selects ${inspectGoalControl?'Goal inspection':'Compact scanning'}`,async t=>{
  const parent=fs.realpathSync(os.tmpdir());
  const root=fs.mkdtempSync(path.join(parent,'gtam-agent-fixture-'));
  t.after(()=>{assert.equal(path.dirname(fs.realpathSync(root)),parent);fs.rmSync(root,{recursive:true});});
  await prepareAgent({root,home:path.join(root,'home'),env:{TEMP:root,TMP:root},evidence:{},until:()=>{},timeoutMs:1000,inspectGoalControl});
  const settings=JSON.parse(fs.readFileSync(path.join(root,'agent.json'),'utf8'));
  assert.equal(settings.scanEnabled,!inspectGoalControl);
  assert.equal(settings.scanIntervalSeconds,2);
  assert.equal(settings.goalInspection.enabled,inspectGoalControl);
 });
}

test('Desktop native Agent diagnostic inherits AppTools from its own Desktop process',async t=>{
 const parent=fs.realpathSync(os.tmpdir()),root=fs.mkdtempSync(path.join(parent,'gtam-agent-native-fixture-'));
 t.after(()=>{assert.equal(path.dirname(fs.realpathSync(root)),parent);fs.rmSync(root,{recursive:true});});
 const diagnostic=await prepareAgent({root,home:path.join(root,'home'),env:{TEMP:root,TMP:root},evidence:{},until:()=>{},timeoutMs:1000,nativeAppTools:true});
 assert.match(diagnostic.mcpConfig,/env_vars = .*CODEX_APP_TOOLS_PIPE_PATH/);
 assert.doesNotMatch(diagnostic.mcpConfig,/CODEX_APP_TOOLS_PIPE_PATH =/);
 assert.doesNotMatch(diagnostic.mcpConfig,/CODEX_APP_TOOLS_CALLER_HOST_ID =/);
});

test("closing a started diagnostic records Agent and Monitor cleanup before handoff",async t=>{
 const parent=fs.realpathSync(os.tmpdir()),root=fs.mkdtempSync(path.join(parent,"gtam-agent-early-close-"));
 const home=path.join(root,"home"),evidence={};
 fs.mkdirSync(home);
 const env={...process.env,CODEX_HOME:home,TEMP:root,TMP:root};
 delete env.CODEX_APP_TOOLS_PIPE_PATH;delete env.CODEX_APP_TOOLS_CALLER_HOST_ID;delete env.CODEX_THREAD_ID;
 async function until(check,reason){
  const deadline=Date.now()+15000;
  while(Date.now()<deadline){
   const result=check();if(result)return result;
   await new Promise(resolve=>setTimeout(resolve,50));
  }
  throw new Error(reason);
 }
 const diagnostic=await prepareAgent({root,home,env,evidence,until,timeoutMs:15000,inspectGoalControl:true});
 t.after(async()=>{
  await diagnostic.close();
  assert.equal(path.dirname(fs.realpathSync(root)),parent);fs.rmSync(root,{recursive:true});
 });
 await diagnostic.start();
 const stateFile=path.join(root,"agent-data","standalone.json");
 const running=await until(()=>{
  const current=JSON.parse(fs.readFileSync(stateFile,"utf8"));
  return current.monitorOwner?current:null;
 },"probe_agent_monitor_unavailable");
 assert.equal(running.monitorOwner.parentPid,running.agentPid);
 process.kill(running.agentPid,0);process.kill(running.monitorPid,0);
 await diagnostic.close();
 assert.deepEqual(evidence.agent,{pid:running.agentPid,monitorPid:running.monitorPid,processesStopped:true});
 assert.throws(()=>process.kill(running.agentPid,0),/ESRCH|EINVAL/);
 assert.throws(()=>process.kill(running.monitorPid,0),/ESRCH|EINVAL/);
});

test("closing an unstarted diagnostic does not claim Agent cleanup",async t=>{
 const parent=fs.realpathSync(os.tmpdir()),root=fs.mkdtempSync(path.join(parent,"gtam-agent-unstarted-")),evidence={};
 t.after(()=>{assert.equal(path.dirname(fs.realpathSync(root)),parent);fs.rmSync(root,{recursive:true});});
 const diagnostic=await prepareAgent({root,home:path.join(root,"home"),env:{TEMP:root,TMP:root},evidence,until:()=>{},timeoutMs:1000});
 await diagnostic.close();
 assert.equal(evidence.agent,undefined);
});
