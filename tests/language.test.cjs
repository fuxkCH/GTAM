const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {readSettings,readNativeSettings,updateSettings,popupLanguages}=require('../lib/settings.cjs');
const {publishStatus}=require('../lib/recovery-status.cjs');
const {recordProjectFailure,readProjectFailures}=require('../lib/project-failure-record.cjs');

function fixture(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'GTAM-language-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 return root;
}

test('language choice persists across settings clients and leaves rules and test content intact',t=>{
 const file=path.join(fixture(t),'config.json');
 const data={configSchemaVersion:2,triggerPatterns:['503 Service Unavailable'],goalTest:{question:'原题',expectedAnswer:'42'},settingsUi:{nativeSettingsEnabled:true}};
 fs.writeFileSync(file,JSON.stringify(data));
 const original=readSettings(file);
 assert.equal(original.values.language,'auto');
 for(const [language,title] of [['en-US','Enable plugin'],['zh-TW','啟用外掛程式'],['zh-CN','启用插件']]){
  const {version}=readSettings(file);
  updateSettings({expectedVersion:version,set:{language}},file);
  const packet=readNativeSettings(file);
  assert.equal(packet.schema.properties.enabled.title,title);
  assert.equal(packet.values.language,language);
  assert.deepEqual(packet.schema.properties.serviceAction.enum,['fixed_iq','notify']);
  const popup=popupLanguages().catalogs[language];
  for(const field of [packet.schema.properties.serviceRetryIntervalSeconds,popup.labels.serviceRetryIntervalSeconds]){
   assert.match(field.description,/1 (秒|second)/u);
   assert.match(field.description,/15 (分钟|分鐘|minutes)/u);
   assert.match(field.description,/900/u);
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(file)),{...data,settingsUi:{...data.settingsUi,language}});
 }
 assert.throws(()=>updateSettings({expectedVersion:readSettings(file).version,set:{language:'../fake'}},file),/language/);
});

test('catalogs cover the same keys and system languages have deterministic fallback',()=>{
 const {resolveLanguage}=require('../lib/i18n.cjs');
 for(const [tag,want] of [['zh-SG','zh-CN'],['zh-Hant','zh-TW'],['zh-HK','zh-TW'],['ja-JP','en-US'],['invalid_tag','en-US']])assert.equal(resolveLanguage('auto',tag),want);
 assert.equal(resolveLanguage('en-US','zh-CN'),'en-US');
 const english=require('../locales/en-US.json');
 for(const name of ['zh-CN','zh-TW']){
  const translations=require('../locales/'+name+'.json');
  assert.deepEqual(Object.keys(translations).sort(),Object.keys(english).sort());
  for(const [key,value] of Object.entries(english)){
   assert.ok(translations[key].trim(),key);
   const placeholders=s=>(s.match(/[{]\w+[}]/g)||[]).sort();
   assert.deepEqual(placeholders(translations[key]),placeholders(value),key);
  }
 }
});

test('localized reports preserve machine codes, free text and mixed-language history',t=>{
 const root=fixture(t),thread={id:'source',cwd:root,hostId:'local'};
 const state={id:'source',sourceTitle:'原文 <title>',goalBefore:{goalId:'g'},status:'deferred',reason:'control_owner_unavailable',goalTest:{passed:true},interruptionId:'example',updatedAt:'2026-12-13T08:00:00Z'};
 let notification;
 const files=publishStatus(state,root,{language:'en-US',notify:value=>notification=value});
 assert.match(notification.message,/deferred/i);
 assert.match(fs.readFileSync(files.html,'utf8'),/lang="en-US"/);
 assert.match(fs.readFileSync(files.html,'utf8'),/原文 &lt;title&gt;/);
 assert.equal(JSON.parse(fs.readFileSync(files.json)).entries[0].reason,state.reason);
 for(const language of ['zh-CN','en-US','zh-TW'])recordProjectFailure({...state,interruptionId:language},thread,language);
 const history=readProjectFailures(root);
 assert.equal(history.entries.length,3);
 assert.ok(history.entries.every(row=>row.timestamp));
 assert.match(fs.readFileSync(history.file,'utf8'),/Reason code/);
});
