const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {readSettings,updateSettings}=require('../lib/settings.cjs');
function fixture(t){
 const parent=fs.realpathSync(os.tmpdir()),root=fs.mkdtempSync(path.join(parent,'compact-settings-')),file=path.join(root,'config.json');
 const initial={enabled:false,scanIntervalSeconds:300,triggerPatterns:['first','second'],goalTest:{question:'Independent question',expectedAnswer:'expected-only-here',timeoutSeconds:300,custom:'keep'},custom:{unchanged:true}};
 fs.writeFileSync(file,JSON.stringify(initial,null,2)+'\n');t.after(()=>{assert.equal(path.dirname(fs.realpathSync(root)),parent);assert.equal(fs.lstatSync(root).isSymbolicLink(),false);fs.rmSync(root,{recursive:true,force:true});});return {root,file,initial};
}
test('native settings expose current primitive values in sections without changing the config',t=>{
 const f=fixture(t),before=fs.readFileSync(f.file),packet=readSettings(f.file);
 assert.equal(packet.values.scanIntervalSeconds,300);assert.equal(packet.values.goalTestQuestion,f.initial.goalTest.question);assert.equal(packet.values.goalTestExpectedAnswer,'expected-only-here');assert.deepEqual(JSON.parse(packet.values.triggerPatternsJson),['first','second']);
 assert.equal(packet.schema.type,'object');assert.equal(packet.schema.additionalProperties,false);assert.match(packet.version,/^[a-f0-9]{64}$/u);
 for(const section of packet.layout.sections)for(const key of section.fields)assert.ok(Object.hasOwn(packet.schema.properties,key),key);
 for(const [key,property] of Object.entries(packet.schema.properties)){assert.ok(['boolean','string','number','integer'].includes(property.type),key);assert.ok(Object.hasOwn(packet.values,key),key);assert.equal(typeof packet.values[key],property.type==='integer'?'number':property.type,key);}
 assert.deepEqual(fs.readFileSync(f.file),before);
});
test('settings entry preferences default to popup enabled and native fields hidden, and persist safely',t=>{
 const f=fixture(t),packet=readSettings(f.file);assert.equal(packet.values.popupEntryEnabled,true);assert.equal(packet.values.nativeSettingsEnabled,false);
 const updated=updateSettings({expectedVersion:packet.version,set:{popupEntryEnabled:false,nativeSettingsEnabled:true}},f.file),raw=JSON.parse(fs.readFileSync(f.file,'utf8'));assert.equal(updated.values.popupEntryEnabled,false);assert.equal(updated.values.nativeSettingsEnabled,true);assert.deepEqual(raw.settingsUi,{popupEntryEnabled:false,nativeSettingsEnabled:true});assert.deepEqual(raw.custom,f.initial.custom);
});

test('notification duration defaults to three seconds and is editable in popup and native settings',t=>{
 const {readNativeSettings,popupLanguages}=require('../lib/settings.cjs'),{normaliseConfig}=require('../lib/config.cjs');
 const f=fixture(t),packet=readSettings(f.file,{popup:true});
 assert.equal(normaliseConfig({}).notificationDurationSeconds,3);
 assert.equal(packet.values.notificationDurationSeconds,3);
 assert.equal(packet.schema.properties.notificationDurationSeconds.minimum,1);
 assert.equal(packet.schema.properties.notificationDurationSeconds.maximum,60);
 assert.ok(packet.layout.sections.some(section=>section.fields.includes('notificationDurationSeconds')));
 const updated=updateSettings({expectedVersion:packet.version,set:{notificationDurationSeconds:7,nativeSettingsEnabled:true}},f.file);
 assert.equal(updated.values.notificationDurationSeconds,7);
 assert.equal(readNativeSettings(f.file).values.notificationDurationSeconds,7);
 assert.equal(JSON.parse(fs.readFileSync(f.file,'utf8')).notificationDurationSeconds,7);
 for(const catalog of Object.values(popupLanguages().catalogs))assert.ok(catalog.labels.notificationDurationSeconds.description);
 const before=fs.readFileSync(f.file);
 for(const value of [0,-1,1.5,61,'3']){
  assert.throws(()=>normaliseConfig({notificationDurationSeconds:value}));
  assert.throws(()=>updateSettings({expectedVersion:updated.version,set:{notificationDurationSeconds:value}},f.file));
  assert.deepEqual(fs.readFileSync(f.file),before);
 }
 const restored=updateSettings({expectedVersion:updated.version,unset:['notificationDurationSeconds']},f.file);
 assert.equal(restored.values.notificationDurationSeconds,3);
});
test('valid edits update booleans, times, patterns and nested test settings while preserving unknown data',t=>{
 const f=fixture(t),before=readSettings(f.file),updated=updateSettings({expectedVersion:before.version,set:{scanIntervalSeconds:120,caseSensitive:true,triggerPatternsJson:JSON.stringify(['短语一','短语二']),goalTestQuestion:'A new independent question',goalTestExpectedAnswer:'new-answer',goalTestTimeoutSeconds:90}},f.file),raw=JSON.parse(fs.readFileSync(f.file,'utf8'));
 assert.equal(updated.values.scanIntervalSeconds,120);assert.notEqual(updated.version,before.version);assert.equal(raw.caseSensitive,true);assert.deepEqual(raw.triggerPatterns,['短语一','短语二']);assert.equal(raw.goalTest.question,'A new independent question');assert.equal(raw.goalTest.expectedAnswer,'new-answer');assert.equal(raw.goalTest.timeoutSeconds,90);assert.equal(raw.goalTest.custom,'keep');assert.deepEqual(raw.custom,f.initial.custom);
});
test('event policies and Goal inspection fields save through the reviewed settings layout and clamp waits',t=>{
 const f=fixture(t),before=readSettings(f.file),updated=updateSettings({expectedVersion:before.version,set:{networkEnabled:true,networkAction:'backoff_iq',networkRetryInitialSeconds:7200,networkRetryMaxSeconds:7200,networkRetryMaxAttempts:5,serviceEnabled:true,serviceRetryIntervalSeconds:7200,serviceRetryMaxAttempts:3,goalInspectionEnabled:true,goalInspectionIntervalMode:'independent',goalInspectionIntervalSeconds:7200,goalInspectionScanMultiplier:2}},f.file),raw=JSON.parse(fs.readFileSync(f.file,'utf8'));
 assert.equal(updated.values.networkEnabled,true);assert.equal(updated.values.networkRetryInitialSeconds,3600);assert.equal(updated.values.networkRetryMaxSeconds,3600);assert.equal(updated.values.serviceRetryIntervalSeconds,900);assert.equal(updated.values.goalInspectionEnabled,true);assert.equal(updated.values.goalInspectionIntervalMode,'independent');assert.equal(updated.values.goalInspectionIntervalSeconds,3600);assert.equal(raw.exceptionPolicies.network.retry.initialSeconds,3600);assert.equal(raw.exceptionPolicies.service.retry.intervalSeconds,900);assert.equal(raw.goalInspection.intervalSeconds,3600);
});
test('a stale settings window cannot overwrite another window or an external editor',t=>{
 const f=fixture(t),old=readSettings(f.file);updateSettings({expectedVersion:old.version,set:{scanIntervalSeconds:120}},f.file);
 const saved=fs.readFileSync(f.file);assert.throws(()=>updateSettings({expectedVersion:old.version,set:{scanIntervalSeconds:240}},f.file),/settings_conflict/u);assert.deepEqual(fs.readFileSync(f.file),saved);
 const current=readSettings(f.file);fs.appendFileSync(f.file,'\n');const manual=fs.readFileSync(f.file);assert.throws(()=>updateSettings({expectedVersion:current.version,set:{caseSensitive:true}},f.file),/settings_conflict/u);assert.deepEqual(fs.readFileSync(f.file),manual);
});
test('unsetting an override restores defaults and retains unrelated nested values',t=>{
 const f=fixture(t),packet=readSettings(f.file);const updated=updateSettings({expectedVersion:packet.version,unset:['scanIntervalSeconds','goalTestTimeoutSeconds']},f.file),raw=JSON.parse(fs.readFileSync(f.file,'utf8'));
 assert.equal(updated.values.scanIntervalSeconds,300);assert.equal(updated.values.goalTestTimeoutSeconds,300);assert.equal(Object.hasOwn(raw,'scanIntervalSeconds'),false);assert.equal(Object.hasOwn(raw.goalTest,'timeoutSeconds'),false);assert.equal(raw.goalTest.custom,'keep');
});
test('invalid field values and malformed patches never partially write the file',t=>{
 const f=fixture(t),packet=readSettings(f.file),before=fs.readFileSync(f.file);
 for(const set of [{enabled:'false'},{scanIntervalSeconds:0},{scanIntervalSeconds:-1},{uiTimeoutSeconds:0},{composerRetryAttempts:1.5},{composerRetryAttempts:0},{goalTestTimeoutSeconds:0},{goalTestQuestion:'  '},{goalTestExpectedAnswer:''},{matchMode:'unknown'},{triggerPatternsJson:'not-json'},{triggerPatternsJson:'[1,2]'},{unexpected:'x'},JSON.parse('{"__proto__":"bad"}')]){
  assert.throws(()=>updateSettings({expectedVersion:packet.version,set},f.file),undefined,JSON.stringify(set));assert.deepEqual(fs.readFileSync(f.file),before);
 }
 for(const patch of [{set:{enabled:true}},{expectedVersion:packet.version,set:[]},{expectedVersion:packet.version,unset:'enabled'},{expectedVersion:packet.version,set:{enabled:true},unset:['enabled']},{expectedVersion:packet.version,unset:['unknown']}]){assert.throws(()=>updateSettings(patch,f.file));assert.deepEqual(fs.readFileSync(f.file),before);}
 assert.equal({}.bad,undefined);
});
test('invalid regex edits are rejected and valid expressions are saved',t=>{
 const f=fixture(t),packet=readSettings(f.file);assert.throws(()=>updateSettings({expectedVersion:packet.version,set:{matchMode:'regex',triggerPatternsJson:'["("]'}},f.file),/regex/u);
 const updated=updateSettings({expectedVersion:packet.version,set:{matchMode:'regex',triggerPatternsJson:'["limit.*compact"]'}},f.file);assert.equal(updated.values.matchMode,'regex');
});
test('an empty patch is read-only and a live writer lock rejects a concurrent write',t=>{
 const f=fixture(t),packet=readSettings(f.file),before=fs.readFileSync(f.file);assert.equal(updateSettings({expectedVersion:packet.version},f.file).version,packet.version);assert.deepEqual(fs.readFileSync(f.file),before);
 fs.writeFileSync(f.file+'.settings.lock',JSON.stringify({pid:process.pid}));assert.throws(()=>updateSettings({expectedVersion:packet.version,set:{enabled:true}},f.file),/settings_busy/u);assert.deepEqual(fs.readFileSync(f.file),before);
});
test('a missing personal config is created without changing bundled defaults',t=>{
 const f=fixture(t),file=path.join(f.root,'new','config.json'),bundled=path.resolve(__dirname,'../config.defaults.json'),before=fs.readFileSync(bundled),packet=readSettings(file);
 assert.equal(fs.existsSync(file),false);updateSettings({expectedVersion:packet.version,set:{scanIntervalSeconds:180}},file);assert.equal(JSON.parse(fs.readFileSync(file,'utf8')).scanIntervalSeconds,180);assert.deepEqual(fs.readFileSync(bundled),before);
});
test('config symlinks and hard links are preserved rather than replaced',t=>{
 const f=fixture(t),linked=path.join(f.root,'linked.json'),packet=readSettings(f.file),before=fs.readFileSync(f.file);fs.linkSync(f.file,linked);
 assert.throws(()=>updateSettings({expectedVersion:packet.version,set:{enabled:true}},f.file),/settings_file_not_regular/u);assert.deepEqual(fs.readFileSync(linked),before);
 fs.unlinkSync(linked);fs.symlinkSync(f.file,linked,'file');const linkedView=readSettings(linked);assert.throws(()=>updateSettings({expectedVersion:linkedView.version,set:{enabled:true}},linked),/settings_file_not_regular/u);assert.deepEqual(fs.readFileSync(f.file),before);
});

test('global scope defaults apply to old settings and preserve an explicit opt-out',t=>{
 const {normaliseConfig}=require('../lib/config.cjs');
 const f=fixture(t),packet=readSettings(f.file);
 assert.equal(packet.values.goalModeOnly,true);
 assert.equal(packet.values.maxFailureAgeDays,30);
 assert.equal(normaliseConfig({}).goalModeOnly,true);
 for(const value of [0,-1,0.5,'30',null])assert.throws(()=>normaliseConfig({maxFailureAgeDays:value}));
 assert.throws(()=>normaliseConfig({goalModeOnly:'false'}));
 updateSettings({expectedVersion:packet.version,set:{goalModeOnly:false,maxFailureAgeDays:7}},f.file);
 const popup=readSettings(f.file,{popup:true});
 assert.equal(popup.values.goalModeOnly,false);
 assert.equal(popup.values.maxFailureAgeDays,7);
});
