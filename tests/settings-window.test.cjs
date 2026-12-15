const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http');
const {EventEmitter}=require('node:events');
const {createSettingsServer,openSettingsWindow,launchSettingsPopup}=require('../lib/settings-window.cjs');
test('native popup entry starts the standalone settings window process detached',async()=>{
 const child=new EventEmitter();let call,unreferenced=false;child.unref=()=>{unreferenced=true;};
 const promise=launchSettingsPopup({executable:'test-node.exe',script:'test-settings.cjs',env:{GTAM_TEST:'1'},spawnProcess:(...args)=>{call=args;process.nextTick(()=>child.emit('spawn'));return child;}});await promise;
 assert.equal(call[0],'test-node.exe');assert.deepEqual(call[1],['test-settings.cjs']);assert.deepEqual(call[2],{cwd:path.resolve(__dirname,'..'),detached:true,env:{GTAM_TEST:'1'},windowsHide:true,stdio:'ignore'});assert.equal(unreferenced,true);
});
test('the shipped JavaScript is rebuilt from the TypeScript UI source',()=>{require('node:child_process').execFileSync(process.execPath,[path.resolve(__dirname,'../scripts/build-settings-ui.cjs'),'--check'],{windowsHide:true,stdio:'pipe'});});
async function fixture(t,options={}){
 const parent=fs.realpathSync(os.tmpdir()),root=fs.mkdtempSync(path.join(parent,'compact-settings-window-')),file=path.join(root,'config.json');
 fs.writeFileSync(file,JSON.stringify({enabled:false,goalTest:{question:'Private benchmark',expectedAnswer:'private-answer'},custom:'retain'}));
 const server=await createSettingsServer({file,...options});
 t.after(async()=>{await server.close();assert.equal(path.dirname(fs.realpathSync(root)),parent);assert.equal(fs.lstatSync(root).isSymbolicLink(),false);fs.rmSync(root,{recursive:true,force:true});});
 const request=(url='/api/settings',options={})=>fetch(server.origin+url,{...options,headers:{'x-compact-settings-token':server.token,origin:server.origin,...options.headers}});
 return {root,file,server,request};
}
test('popup serves local compiled assets without embedding the question, answer or token',async t=>{
 const f=await fixture(t);assert.equal(new URL(f.server.url).hostname,'127.0.0.1');assert.equal(new URL(f.server.url).search,'');assert.ok(new URL(f.server.url).hash.includes(f.server.token));
 for(const asset of ['/','/settings.js','/settings.css']){const response=await fetch(f.server.origin+asset),body=await response.text();assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');assert.ok(!body.includes('private-answer'));assert.ok(!body.includes('Private benchmark'));assert.ok(!body.includes(f.server.token));assert.ok(!/https?:\/\//u.test(body));}
 const response=await fetch(f.server.origin+'/');const html=await response.text();assert.match(response.headers.get('content-security-policy'),/default-src 'none'/u);assert.match(html,/lang="zh-CN"/u);assert.match(html,/GTAM · GOAL-TASK AUTOMATIC MANAGEMENT/u);
});
test('popup requires its capability and rejects other origins, rebinding and path traversal',async t=>{
 const f=await fixture(t);assert.equal((await fetch(f.server.origin+'/api/settings')).status,403);assert.equal((await f.request('/api/settings',{headers:{origin:'https://unrelated.invalid'}})).status,403);
 assert.equal((await fetch(f.server.origin+'/api/settings?token='+f.server.token)).status,404);assert.equal((await f.request('/api/../../config.json')).status,404);
 const status=await new Promise((resolve,reject)=>{const req=http.request(f.server.origin+'/',{headers:{host:'attacker.invalid'}},res=>{res.resume();resolve(res.statusCode);});req.once('error',reject);req.end();});assert.equal(status,403);
 const saved=fs.readFileSync(f.file,'utf8');assert.equal((await f.request('/api/settings',{method:'POST',headers:{'content-type':'application/json',origin:'https://unrelated.invalid'},body:'{}'})).status,403);assert.equal(fs.readFileSync(f.file,'utf8'),saved);
});
test('popup reads all categories from legacy settings without migrating on open',async t=>{
 const f=await fixture(t);
 const legacy={configSchemaVersion:1,triggerPatterns:['old'],resumeGoalAfterCompact:false,exceptionPolicies:{network:{retry:{initialSeconds:41}}}};
 fs.writeFileSync(f.file,JSON.stringify(legacy));
 const packet=await (await f.request()).json();
 assert.equal(packet.values.contextTriggerPatternsJson,'["old"]');
 assert.equal(packet.values.contextAction,'compact_only');
 assert.equal(packet.values.networkRetryInitialSeconds,41);
 assert.equal(packet.values.authAction,'notify');
 assert.equal(packet.values.serviceAction,'fixed_iq');
 assert.deepEqual(JSON.parse(fs.readFileSync(f.file)),legacy);
});
test('popup shares versioned validation and preserves edits on invalid or conflicting saves',async t=>{
 const f=await fixture(t),packet=await (await f.request()).json(),post=patch=>f.request('/api/settings',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(patch)});
 const good=await post({expectedVersion:packet.version,set:{scanIntervalSeconds:180,goalTestQuestion:'New independent question'}});assert.equal(good.status,200);const latest=await good.json();assert.equal(latest.values.scanIntervalSeconds,180);assert.equal(JSON.parse(fs.readFileSync(f.file)).custom,'retain');
 const saved=fs.readFileSync(f.file,'utf8');assert.equal((await post({expectedVersion:packet.version,set:{scanIntervalSeconds:10}})).status,409);assert.equal((await post({expectedVersion:latest.version,set:{scanIntervalSeconds:-1}})).status,400);assert.equal(fs.readFileSync(f.file,'utf8'),saved);
 assert.equal((await f.request('/api/settings',{method:'POST',headers:{'content-type':'text/plain'},body:'{}'})).status,415);assert.equal((await f.request('/api/settings',{method:'POST',headers:{'content-type':'application/json'},body:'{'})).status,400);
 assert.equal((await f.request('/api/settings',{method:'POST',headers:{'content-type':'application/json'},body:'x'.repeat(65537)})).status,413);assert.equal(fs.readFileSync(f.file,'utf8'),saved);
});
test('popup launcher receives only the local URL and closes its server on launch failure',async t=>{
 const f=await fixture(t);let launched;const popup=await openSettingsWindow({file:f.file,launch:async url=>{launched=url;}});t.after(()=>popup.close());assert.equal(launched,popup.url);assert.ok(!launched.includes('private-answer'));
 let failedOrigin;await assert.rejects(openSettingsWindow({file:f.file,launch:async url=>{failedOrigin=new URL(url).origin;throw new Error('launcher_unavailable');}}),/launcher_unavailable/u);await assert.rejects(fetch(failedOrigin));
});
test('closed or abandoned settings windows release only their own local server',async t=>{
 const f=await fixture(t),other=await createSettingsServer({file:f.file});t.after(()=>other.close());assert.equal((await f.request('/api/close',{method:'POST'})).status,204);
 await new Promise(resolve=>setTimeout(resolve,30));await assert.rejects(fetch(f.server.origin));assert.equal((await fetch(other.origin+'/')).status,200);
 const abandoned=await createSettingsServer({file:f.file,idleMilliseconds:40});t.after(()=>abandoned.close());await new Promise(resolve=>setTimeout(resolve,80));await assert.rejects(fetch(abandoned.origin));
});
test('failure endpoint reads only the explicitly bound project and keeps log data read-only',async t=>{
 const f=await fixture(t),project=path.join(f.root,'project'),source=path.join(project,'src');fs.mkdirSync(source,{recursive:true});fs.mkdirSync(path.join(project,'.git'));const {recordProjectFailure}=require('../lib/project-failure-record.cjs');recordProjectFailure({id:'source',sourceTitle:'业务会话',sourceCwd:source,interruptionId:'turn',goalBefore:{goalId:'goal'},status:'goal_test_failed',goalTestAttempt:1,goalTestExpectedAnswer:'21',goalTest:{passed:false,reason:'test_answer_incorrect',answer:'20'},scanIntervalSeconds:300,updatedAt:'2026-12-07T02:00:00Z'},{id:'source',cwd:source,hostId:'local'});await f.server.close();const bound=await createSettingsServer({file:f.file,projectRoot:source});t.after(()=>bound.close());const response=await fetch(bound.origin+'/api/failures',{headers:{'x-compact-settings-token':bound.token}}),value=await response.json();assert.equal(response.status,200);assert.equal(value.available,true);assert.equal(value.entries.length,1);assert.equal(value.entries[0].fields['会话'],'业务会话');assert.equal(value.entries[0].fields['实际答案 / 预期答案'],'20 / 21');assert.equal((await fetch(bound.origin+'/api/failures?path='+encodeURIComponent(process.env.USERPROFILE),{headers:{'x-compact-settings-token':bound.token}})).status,404);
});


test('popup default size fits content width and stays inside a small screen work area',async()=>{
 const {settingsWindowSize}=require('../lib/settings-window.cjs');
 assert.deepEqual(settingsWindowSize({width:1920,height:1080}),{width:760,height:720});
 assert.deepEqual(settingsWindowSize({width:640,height:480}),{width:640,height:480});
});
