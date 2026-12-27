const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{spawn}=require('node:child_process'),readline=require('node:readline'),{once}=require('node:events');
const {createSettingsServer}=require('../lib/settings-window.cjs');
async function fixture(t,initial={enabled:false,goalTest:{question:'Independent question',expectedAnswer:'expected-only-here'}}){
 const parent=fs.realpathSync(os.tmpdir()),root=fs.mkdtempSync(path.join(parent,'compact-settings-protocol-')),file=path.join(root,'config.json');
 fs.writeFileSync(file,JSON.stringify(initial));
 const child=spawn(process.execPath,[path.resolve(__dirname,'../bin/monitor.cjs')],{windowsHide:true,env:{...process.env,CODEX_HOME:root,COMPACT_TRIGGER_CONFIG:file,COMPACT_TRIGGER_DATA:root,CODEX_APP_TOOLS_PIPE_PATH:'',CODEX_THREAD_ID:''},stdio:['pipe','pipe','pipe']});
 const responses=new Map();let sequence=0,stderr='';child.stderr.on('data',bytes=>stderr+=bytes);
 const lines=readline.createInterface({input:child.stdout});lines.on('line',line=>{const message=JSON.parse(line);responses.get(message.id)?.(message);});
 function request(method,params){const id=++sequence;return new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('MCP request timed out: '+stderr)),15000);responses.set(id,message=>{clearTimeout(timer);resolve(message);});child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');});}
 t.after(async()=>{child.stdin.end();if(child.exitCode===null&&child.signalCode===null)await once(child,'exit');assert.equal(path.dirname(fs.realpathSync(root)),parent);assert.equal(fs.lstatSync(root).isSymbolicLink(),false);fs.rmSync(root,{recursive:true,force:true});});
 const initialized=await request('initialize',{protocolVersion:'2025-11-25',clientInfo:{name:'native-settings-test',version:'1'}});return {request,file,root,initialized};
}
test('MCP advertises native plugin settings with the documented capability and tool schemas',async t=>{
 const f=await fixture(t),cap=f.initialized.result.capabilities.experimental?.['openai/settings'];assert.deepEqual(cap,{readTool:'compact_trigger_settings_read',updateTool:'compact_trigger_settings_update'});
 const listed=(await f.request('tools/list',{})).result.tools,readTool=listed.find(row=>row.name===cap.readTool),updateTool=listed.find(row=>row.name===cap.updateTool),popupTool=listed.find(row=>row.name==='gtam_settings_open_popup');assert.ok(readTool);assert.ok(updateTool);assert.ok(popupTool);
 for(const tool of [readTool,updateTool,popupTool])assert.deepEqual(tool._meta.ui.visibility,['app']);
 assert.deepEqual(readTool.outputSchema.required,['schema','values']);assert.deepEqual(updateTool.inputSchema.properties.set.additionalProperties,false);assert.equal(updateTool.inputSchema.properties.set.minProperties,1);assert.deepEqual(updateTool.outputSchema.required,['values']);
 assert.equal(listed[0].name,'compact_trigger_status');assert.ok(!JSON.stringify(listed).includes('expected-only-here'));
 const packet=(await f.request('tools/call',{name:cap.readTool,arguments:{}})).result.structuredContent;assert.deepEqual(Object.keys(packet.schema.properties).sort(),['nativeSettingsEnabled','popupEntryEnabled']);assert.deepEqual(Object.keys(packet.values).sort(),['nativeSettingsEnabled','popupEntryEnabled']);assert.equal(packet.values.nativeSettingsEnabled,false);assert.equal(packet.values.popupEntryEnabled,true);assert.ok(Array.isArray(packet.layout));assert.ok(packet.layout.length>0);assert.equal(Object.hasOwn(packet,'version'),false);assert.deepEqual(Object.keys(packet.schema),['type','properties','required']);
});
test('MCP exposes the right-panel results tool and rejects an unspecified target before opening',async t=>{
 const f=await fixture(t),tools=(await f.request('tools/list',{})).result.tools;
 const tool=tools.find(row=>row.name==='gtam_test_results_open');assert.ok(tool);assert.deepEqual(tool.inputSchema.required,['threadId']);
 const result=(await f.request('tools/call',{name:tool.name,arguments:{}})).result;
 assert.equal(result.isError,true);assert.match(result.content[0].text,/test_results_thread_required/u);
 assert.equal(fs.existsSync(path.join(f.root,'test-results')),false);
});

test('Open advertises an app-only thread entrypoint backed by a readable MCP App resource',async t=>{
 const f=await fixture(t),tools=(await f.request('tools/list',{})).result.tools;
 const tool=tools.find(row=>row.name==='gtam_test_results_view');assert.ok(tool);
 assert.deepEqual(tool._meta['openai/ui'].entrypoints,[{type:'thread'}]);
 assert.deepEqual(tool._meta.ui.visibility,['app']);
 assert.equal(tool.annotations.readOnlyHint,true);
 assert.deepEqual(tool.inputSchema,{type:'object',properties:{},additionalProperties:false});
 assert.deepEqual(f.initialized.result.capabilities.resources,{});
 const resources=(await f.request('resources/list',{})).result.resources;
 assert.equal(resources.length,1);assert.equal(resources[0].uri,tool._meta.ui.resourceUri);
 const response=(await f.request('resources/read',{uri:resources[0].uri})).result;
 assert.equal(response.contents[0].mimeType,'text/html;profile=mcp-app');
 assert.match(response.contents[0].text,/ui\/initialize/u);
 assert.match(response.contents[0].text,/ui\/notifications\/initialized/u);
 assert.ok(!response.contents[0].text.includes('expected-only-here'));
 assert.equal((await f.request('resources/read',{uri:'file:///private'})).error.code,-32602);
});

test('Open reads only its host thread and refreshes after reopening without creating a Goal or a test',async t=>{
 const f=await fixture(t),{appendRecord}=require('../lib/test-records.cjs');
 const record=(sourceThreadId,threadId,passed,validity='valid')=>appendRecord({type:'test',sourceThreadId,threadId,finishedAt:'2026-12-07T02:04:06Z',result:{passed,validity,answer:'private-answer',proofHash:threadId}},f.root);
 record('source','test-1',true);record('other','test-2',false);
 const call=meta=>f.request('tools/call',{name:'gtam_test_results_view',arguments:{},_meta:meta});
 const first=(await call({threadId:'source',thread_id:'source'})).result;
 assert.ok(!first.isError);assert.equal(first.structuredContent.rows.length,1);
 assert.equal(first.structuredContent.rows[0].outcome,'passed');
 assert.match(first.structuredContent.history[0].result,/private-answer/u);
 assert.ok(!JSON.stringify(first).includes('expected-only-here'));
 const other=(await call({thread_id:'other'})).result.structuredContent;
 assert.equal(other.rows.length,1);assert.equal(other.rows[0].outcome,'failed');
 assert.deepEqual((await call({threadId:'empty'})).result.structuredContent.rows,[]);
 record('source','test-3',false,'invalid');
 const reopened=(await call({threadId:'source'})).result.structuredContent;
 assert.equal(reopened.rows.length,2);assert.equal(reopened.rows[1].outcome,'incomplete');
 assert.equal(fs.existsSync(path.join(f.root,'goals_1.sqlite')),false);
 assert.equal(fs.existsSync(path.join(f.root,'tasks')),false);
 assert.equal(fs.existsSync(path.join(f.root,'test-results')),false);
});

test('Open requires a consistent host thread and rejects an explicit replacement target',async t=>{
 const f=await fixture(t);
 for(const meta of [undefined,{}, {threadId:''},{threadId:'source',thread_id:'other'}]){
  const response=(await f.request('tools/call',{name:'gtam_test_results_view',arguments:{},_meta:meta})).result;
  assert.equal(response.isError,true);
 }
 const response=(await f.request('tools/call',{name:'gtam_test_results_view',arguments:{threadId:'other'},_meta:{threadId:'source'}})).result;
 assert.equal(response.isError,true);
 assert.equal(fs.existsSync(path.join(f.root,'test-results')),false);
});
test('native settings exposes the reviewed groups and per-event handling fields',async t=>{
 const f=await fixture(t,{enabled:false,settingsUi:{nativeSettingsEnabled:true},goalTest:{question:'Independent question',expectedAnswer:'expected-only-here'}}),cap=f.initialized.result.capabilities.experimental?.['openai/settings'],listed=(await f.request('tools/list',{})).result.tools,popupTool=listed.find(row=>row.name==='gtam_settings_open_popup');
 const packet=(await f.request('tools/call',{name:cap.readTool,arguments:{}})).result.structuredContent;
 assert.deepEqual(packet.layout.map(group=>group.title),['设置入口','原生设置入口（已展开）','触发机制','通用事件处理','上下文超限 / 会话回复轮数上限','网络断连','接口拒绝 / 鉴权 / 配额','服务故障 / 限流','智商测试','智商巡检','日志']);
 for(const group of packet.layout){assert.equal(group.kind,'group');for(const item of group.items)assert.ok(['property','tool'].includes(item.kind));}
 const popupGroup=packet.layout.find(group=>group.title==='设置入口'),popupEntry=popupGroup.items.find(item=>item.kind==='tool');assert.deepEqual(popupEntry,{kind:'tool',tool:'gtam_settings_open_popup'});assert.equal(popupTool.title,'打开完整设置弹窗（长文本编辑）');assert.deepEqual(popupTool._meta.ui.visibility,['app']);
 const entries=Object.fromEntries(packet.layout.map(group=>[group.title,group.items.filter(item=>item.kind==='property').map(item=>item.property)])),all=packet.layout.flatMap(group=>group.items.filter(item=>item.kind==='property').map(item=>item.property));
 assert.equal(new Set(all).size,all.length);assert.deepEqual([...all].sort(),Object.keys(packet.schema.properties).filter(id=>id!=='resumeGoalAfterCompact').sort());
 assert.ok(entries['通用事件处理'].includes('triggerPatternsJson'));
 for(const id of ['contextEnabled','contextAction','contextCompactObservationSeconds','networkEnabled','networkAction','networkRetryInitialSeconds','networkRetryMaxSeconds','networkRetryMaxAttempts','serviceEnabled','serviceAction','serviceRetryIntervalSeconds','serviceRetryMaxAttempts','authEnabled','authAction']){
  const owner=packet.layout.find(group=>group.items.some(item=>item.property===id));assert.ok(owner,id);
  assert.notEqual(owner.title,'通用事件处理',id);
 }
 for(const id of ['contextEnabled','contextAction','networkEnabled','networkAction','networkRetryInitialSeconds','serviceEnabled','serviceAction','authEnabled','authAction','goalInspectionEnabled','goalInspectionIntervalMode','goalInspectionScanMultiplier','goalInspectionIntervalSeconds'])assert.ok(Object.hasOwn(packet.values,id),id);
 assert.match(packet.schema.properties.networkAction.description,/网络断连/u);
});
test('native settings default to the popup entry and reveal native fields only when enabled',async t=>{
 const f=await fixture(t),cap=f.initialized.result.capabilities.experimental?.['openai/settings'];
 let packet=(await f.request('tools/call',{name:cap.readTool,arguments:{}})).result.structuredContent;assert.deepEqual(packet.layout.map(group=>group.title),['设置入口','原生设置入口（默认收起）']);assert.equal(packet.layout[0].items.some(item=>item.kind==='tool'&&item.tool==='gtam_settings_open_popup'),true);
 const enabled=(await f.request('tools/call',{name:cap.updateTool,arguments:{set:{nativeSettingsEnabled:true}}})).result.structuredContent;assert.equal(enabled.values.nativeSettingsEnabled,true);
 packet=(await f.request('tools/call',{name:cap.readTool,arguments:{}})).result.structuredContent;assert.ok(packet.schema.properties.goalTestQuestion);assert.ok(packet.layout.some(group=>group.title==='智商测试'));
 const disabled=(await f.request('tools/call',{name:cap.updateTool,arguments:{set:{popupEntryEnabled:false,nativeSettingsEnabled:false}}})).result.structuredContent;assert.equal(disabled.values.popupEntryEnabled,false);
 packet=(await f.request('tools/call',{name:cap.readTool,arguments:{}})).result.structuredContent;assert.deepEqual(packet.layout.map(group=>group.title),['设置入口','原生设置入口（默认收起）']);assert.equal(packet.layout[0].items.some(item=>item.kind==='tool'&&item.tool==='gtam_settings_open_popup'),false);assert.ok(packet.schema.properties.nativeSettingsEnabled);
});
test('native layout only references properties included in a legacy settings schema',async t=>{
 const f=await fixture(t,{enabled:false,configSchemaVersion:1,exceptionPolicies:{context:{enabled:true,action:'compact_iq'}},goalTest:{question:'Independent question',expectedAnswer:'expected-only-here'}}),cap=f.initialized.result.capabilities.experimental?.['openai/settings'];
 const packet=(await f.request('tools/call',{name:cap.readTool,arguments:{}})).result.structuredContent,properties=new Set(Object.keys(packet.schema.properties));
 for(const group of packet.layout)for(const item of group.items)if(item.kind==='property')assert.ok(properties.has(item.property),item.property);
});
test('the native settings update follows the changed-values contract and preserves other settings',async t=>{
 const f=await fixture(t),cap=f.initialized.result.capabilities.experimental?.['openai/settings'];
 const saved=(await f.request('tools/call',{name:cap.updateTool,arguments:{set:{scanIntervalSeconds:180,goalTestQuestion:'Changed in native UI'}}})).result;
 assert.equal(saved.structuredContent.values.scanIntervalSeconds,180);assert.equal(JSON.parse(fs.readFileSync(f.file,'utf8')).goalTest.question,'Changed in native UI');assert.equal(JSON.parse(fs.readFileSync(f.file,'utf8')).goalTest.expectedAnswer,'expected-only-here');
 const staleShape=(await f.request('tools/call',{name:cap.updateTool,arguments:{expectedVersion:'not-part-of-the-native-contract',set:{scanIntervalSeconds:240}}})).result;assert.equal(staleShape.isError,true);
 assert.deepEqual((await f.request('ping')).result,{});
 assert.equal(fs.existsSync(path.join(f.root,'goals_1.sqlite')),false);
});
test('native settings and popup read and write the same user configuration',async t=>{
 const f=await fixture(t,{enabled:false,settingsUi:{nativeSettingsEnabled:true},goalTest:{question:'Independent question',expectedAnswer:'expected-only-here'}}),cap=f.initialized.result.capabilities.experimental?.['openai/settings'],popup=await createSettingsServer({file:f.file});t.after(()=>popup.close());
 const nativeSave=(await f.request('tools/call',{name:cap.updateTool,arguments:{set:{scanIntervalSeconds:180}}})).result;assert.equal(nativeSave.structuredContent.values.scanIntervalSeconds,180);
 const popupRead=await (await fetch(popup.origin+'/api/settings',{headers:{'x-compact-settings-token':popup.token}})).json();assert.equal(popupRead.values.scanIntervalSeconds,180);
 const popupSave=await fetch(popup.origin+'/api/settings',{method:'POST',headers:{'x-compact-settings-token':popup.token,origin:popup.origin,'content-type':'application/json'},body:JSON.stringify({expectedVersion:popupRead.version,set:{scanIntervalSeconds:240}})});assert.equal(popupSave.status,200);
 const nativeRead=(await f.request('tools/call',{name:cap.readTool,arguments:{}})).result.structuredContent;assert.equal(nativeRead.values.scanIntervalSeconds,240);
});
