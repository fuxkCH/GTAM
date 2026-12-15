const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {normaliseConfig}=require('../lib/config.cjs'),{readSettings,updateSettings}=require('../lib/settings.cjs');
function fixture(t,raw){const parent=fs.realpathSync(os.tmpdir()),root=fs.mkdtempSync(path.join(parent,'gtam-config-policy-')),file=path.join(root,'config.json');if(raw)fs.writeFileSync(file,JSON.stringify(raw)+'\n');t.after(()=>{assert.equal(path.dirname(fs.realpathSync(root)),parent);assert.equal(fs.lstatSync(root).isSymbolicLink(),false);fs.rmSync(root,{recursive:true,force:true});});return file;}
test('normalisation resolves legacy per-field sources without mutating raw or disabling inspection defaults',()=>{
 const raw={triggerPatterns:['legacy'],matchMode:'regex',resumeGoalAfterCompact:false,exceptionPolicies:{network:{retry:{initialSeconds:40}}}},before=structuredClone(raw),c=normaliseConfig(raw);
 assert.deepEqual(c.exceptionPolicies.context.triggerPatterns,['legacy']);assert.equal(c.exceptionPolicies.context.action,'compact_only');assert.equal(c.exceptionPolicies.network.retry.initialSeconds,40);assert.equal(c.exceptionPolicies.network.retry.maxSeconds,3600);assert.equal(c.goalInspection.enabled,true);assert.equal(c.goalInspection.scanMultiplier,2);assert.equal(c.configSchemaVersion,2);assert.deepEqual(raw,before);
});
test('shadowed legacy execution fields do not override or invalidate explicit new values',()=>{
 const c=normaliseConfig({uiTimeoutSeconds:-1,composerRetryAttempts:0,exceptionPolicies:{context:{execution:{uiTimeoutSeconds:9,composerRetryAttempts:4}}}});assert.equal(c.uiTimeoutSeconds,9);assert.equal(c.composerRetryAttempts,4);
});
test('unsafe numbers, version downgrades and invalid category actions are rejected',()=>{
 const cases=[{configSchemaVersion:3},{configSchemaVersion:1.5},{goalTest:{timeoutSeconds:Infinity}},{goalTest:{timeoutSeconds:'300'}},{waitForIdleSeconds:Infinity},{uiTimeoutSeconds:NaN},{inputIdleSeconds:-1},{goalInspection:{scanMultiplier:1.5}},{goalInspection:{intervalMode:'other'}},{goalInspection:{intervalSeconds:0}},{exceptionPolicies:{network:{enabled:'yes'}}},{exceptionPolicies:{network:{action:'compact_iq'}}},{exceptionPolicies:{context:{action:'compact_only'}}},{exceptionPolicies:{context:{triggerPatterns:[1]}}},{exceptionPolicies:{network:{retry:{initialSeconds:301,maxSeconds:300}}}},{exceptionPolicies:{service:{retry:{maxAttempts:0}}}},{exceptionPolicies:{auth:{execution:{uiTimeoutSeconds:Infinity}}}}];
 for(const raw of cases)assert.throws(()=>normaliseConfig(raw),undefined,JSON.stringify(raw));
 assert.equal(normaliseConfig({inputIdleSeconds:0,scanIntervalSeconds:0.00001}).inputIdleSeconds,0);assert.equal(normaliseConfig({scanIntervalSeconds:2147483.648}).scanIntervalSeconds,3600);assert.equal(normaliseConfig({scanIntervalSeconds:Number.MAX_SAFE_INTEGER}).scanIntervalSeconds,3600);
});
test('saving only network preserves legacy context and unknown nested values and upgrades only on write',t=>{
 const initial={matchMode:'regex',triggerPatterns:['old.*rule'],resumeGoalAfterCompact:false,custom:{keep:true},exceptionPolicies:{network:{retry:{custom:'keep'}}}},file=fixture(t,initial),before=fs.readFileSync(file),packet=readSettings(file);assert.deepEqual(fs.readFileSync(file),before);
 assert.equal(packet.schema.properties.networkEnabled,undefined);assert.equal(packet.schema.properties.goalInspectionEnabled,undefined);
 updateSettings({expectedVersion:packet.version,set:{networkEnabled:true,networkRetryInitialSeconds:45}},file);
 const raw=JSON.parse(fs.readFileSync(file,'utf8')),c=normaliseConfig(raw);assert.equal(raw.configSchemaVersion,2);assert.deepEqual(raw.triggerPatterns,initial.triggerPatterns);assert.equal(raw.resumeGoalAfterCompact,false);assert.equal(raw.exceptionPolicies.context,undefined);assert.equal(raw.exceptionPolicies.network.retry.custom,'keep');assert.deepEqual(raw.custom,initial.custom);assert.equal(c.exceptionPolicies.context.action,'compact_only');assert.equal(c.exceptionPolicies.network.retry.initialSeconds,45);
});
test('new and old context aliases update one effective source and conflict atomically',t=>{
 const file=fixture(t,{triggerPatterns:['old'],exceptionPolicies:{context:{triggerPatterns:['new']}}});let packet=readSettings(file);assert.deepEqual(JSON.parse(packet.values.triggerPatternsJson),['new']);assert.equal(packet.origins['context.triggerPatterns'],'explicit');assert.ok(packet.warnings.some(w=>w.field==='context.triggerPatterns'));
 updateSettings({expectedVersion:packet.version,set:{triggerPatternsJson:'["updated"]'}},file);let raw=JSON.parse(fs.readFileSync(file,'utf8'));assert.deepEqual(raw.triggerPatterns,['old']);assert.deepEqual(raw.exceptionPolicies.context.triggerPatterns,['updated']);
 packet=readSettings(file);const before=fs.readFileSync(file);assert.throws(()=>updateSettings({expectedVersion:packet.version,set:{triggerPatternsJson:'["a"]',contextTriggerPatternsJson:'["b"]'}},file),/alias_conflict/);assert.deepEqual(fs.readFileSync(file),before);
 updateSettings({expectedVersion:packet.version,set:{triggerPatternsJson:'["same"]',contextTriggerPatternsJson:'["same"]'}},file);raw=JSON.parse(fs.readFileSync(file,'utf8'));assert.deepEqual(raw.exceptionPolicies.context.triggerPatterns,['same']);
});
test('old aliases retain their legacy path until a new path is explicitly chosen',t=>{
 const file=fixture(t,{triggerPatterns:['old'],matchMode:'contains'});let p=readSettings(file);updateSettings({expectedVersion:p.version,set:{triggerPatternsJson:'["legacy-edited"]'}},file);let raw=JSON.parse(fs.readFileSync(file,'utf8'));assert.deepEqual(raw.triggerPatterns,['legacy-edited']);assert.equal(raw.exceptionPolicies,undefined);
 p=readSettings(file);updateSettings({expectedVersion:p.version,set:{contextTriggerPatternsJson:'["new-explicit"]'}},file);raw=JSON.parse(fs.readFileSync(file,'utf8'));assert.deepEqual(raw.exceptionPolicies.context.triggerPatterns,['new-explicit']);
});
test('unset removes both aliased sources so an old value cannot reappear',t=>{
 const file=fixture(t,{triggerPatterns:['old'],matchMode:'regex',exceptionPolicies:{context:{triggerPatterns:['new'],matchMode:'contains',custom:'keep'}}});let p=readSettings(file);p=updateSettings({expectedVersion:p.version,unset:['triggerPatternsJson','contextMatchMode']},file);const raw=JSON.parse(fs.readFileSync(file,'utf8'));assert.equal(Object.hasOwn(raw,'triggerPatterns'),false);assert.equal(Object.hasOwn(raw,'matchMode'),false);assert.equal(Object.hasOwn(raw.exceptionPolicies.context,'triggerPatterns'),false);assert.equal(Object.hasOwn(raw.exceptionPolicies.context,'matchMode'),false);assert.equal(raw.exceptionPolicies.context.custom,'keep');assert.deepEqual(JSON.parse(p.values.triggerPatternsJson),require('../config.defaults.json').triggerPatterns);
});
test('legacy compact-only semantics survive reads and explicit action changes without serialising the internal enum',t=>{
 const file=fixture(t,{resumeGoalAfterCompact:false});let p=readSettings(file);assert.equal(p.values.resumeGoalAfterCompact,false);p=updateSettings({expectedVersion:p.version,set:{networkEnabled:true}},file);let raw=JSON.parse(fs.readFileSync(file,'utf8'));assert.equal(raw.exceptionPolicies.context,undefined);
 p=updateSettings({expectedVersion:p.version,set:{contextAction:'compact_iq'}},file);assert.equal(p.values.resumeGoalAfterCompact,true);p=updateSettings({expectedVersion:p.version,set:{resumeGoalAfterCompact:false}},file);raw=JSON.parse(fs.readFileSync(file,'utf8'));assert.equal(raw.resumeGoalAfterCompact,false);assert.notEqual(raw.exceptionPolicies.context?.action,'compact_only');assert.equal(normaliseConfig(raw).exceptionPolicies.context.action,'compact_only');
});
test('higher config versions reject even empty save and preserve bytes',t=>{
 const file=fixture(t,{configSchemaVersion:3,custom:'keep'}),before=fs.readFileSync(file);assert.throws(()=>readSettings(file),/unsupported_config_version/);assert.throws(()=>updateSettings({expectedVersion:'not-a-supported-version',set:{enabled:true}},file));assert.deepEqual(fs.readFileSync(file),before);
});
test('a missing personal config writes only actual edits and schema version',t=>{
 const file=fixture(t),p=readSettings(file);assert.equal(p.values.enabled,true);const saved=updateSettings({expectedVersion:p.version,set:{scanIntervalSeconds:90}},file);assert.equal(saved.values.enabled,true);assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),{configSchemaVersion:2,scanIntervalSeconds:90});
});
test('an existing legacy config with omitted enabled stays disabled through its first save',t=>{
 const file=fixture(t,{custom:'keep'}),p=readSettings(file);assert.equal(p.values.enabled,false);const saved=updateSettings({expectedVersion:p.version,set:{scanIntervalSeconds:90}},file);assert.equal(saved.values.enabled,false);const raw=JSON.parse(fs.readFileSync(file,'utf8'));assert.equal(raw.enabled,false);assert.equal(raw.configSchemaVersion,2);assert.equal(raw.custom,'keep');
});
test('disabled category syntax errors are rejected without partial save',t=>{
 const file=fixture(t,{custom:'keep'}),p=readSettings(file),before=fs.readFileSync(file);assert.throws(()=>updateSettings({expectedVersion:p.version,set:{networkMatchMode:'regex',networkTriggerPatternsJson:'["("]'}},file),/settings_invalid_regex/);assert.deepEqual(fs.readFileSync(file),before);
});
