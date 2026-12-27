const fs=require('node:fs'),path=require('node:path'),{createHash,randomUUID}=require('node:crypto');
const {configPath,loadConfig,normaliseConfig}=require('./config.cjs'),{acquireLock,matchBatches}=require('./recovery.cjs');
const {MAX_WAIT_SECONDS,SERVICE_MAX_WAIT_SECONDS,errorCodeCatalog}=require('./exception-policy.cjs');
const {messages,languages,resolveLanguage}=require('./i18n.cjs');
const fields=[
 ['enabled',['enabled'],'boolean'],
 ['stopHookEnabled',['stopHookEnabled'],'boolean'],
 ['postModelRequestHookEnabled',['postModelRequestHookEnabled'],'boolean'],
 ['scanEnabled',['scanEnabled'],'boolean'],
 ['scanIntervalSeconds',['scanIntervalSeconds'],'number'],
 ['goalModeOnly',['goalModeOnly'],'boolean'],
 ['maxFailureAgeDays',['maxFailureAgeDays'],'integer'],
 ['notificationDurationSeconds',['notificationDurationSeconds'],'integer'],
 ['matchMode',['matchMode'],'string'],
 ['caseSensitive',['caseSensitive'],'boolean'],
 ['triggerPatternsJson',['triggerPatterns'],'string'],
 ['resumeGoalAfterCompact',['resumeGoalAfterCompact'],'boolean'],
 ['compactObservationSeconds',['compactObservationSeconds'],'number'],
 ['waitForIdleSeconds',['waitForIdleSeconds'],'number'],
 ['uiTimeoutSeconds',['uiTimeoutSeconds'],'number'],
 ['composerRetryAttempts',['composerRetryAttempts'],'integer'],
 ['composerRetryIntervalSeconds',['composerRetryIntervalSeconds'],'number'],
 ['popupEntryEnabled',['settingsUi','popupEntryEnabled'],'boolean'],
 ['nativeSettingsEnabled',['settingsUi','nativeSettingsEnabled'],'boolean'],
 ['goalTestQuestion',['goalTest','question'],'string'],
 ['goalTestExpectedAnswer',['goalTest','expectedAnswer'],'string'],
 ['goalTestTimeoutSeconds',['goalTest','timeoutSeconds'],'number'],
 ['inputIdleSeconds',['inputIdleSeconds'],'number'],
 ['completionTimeoutSeconds',['completionTimeoutSeconds'],'number'],
 ['language',['settingsUi','language'],'string']
].map(([id,keys,type])=>({id,keys,type}));
const byId=new Map(fields.map(field=>[field.id,field]));
// Register new fields now, but keep unwired features out of the shipped UI.
const contextAliases={matchMode:['matchMode'],caseSensitive:['caseSensitive'],triggerPatterns:['triggerPatterns'],action:['resumeGoalAfterCompact'],compactObservationSeconds:['compactObservationSeconds'],'execution.composerRetryAttempts':['composerRetryAttempts'],'execution.composerRetryIntervalSeconds':['composerRetryIntervalSeconds'],'execution.uiTimeoutSeconds':['uiTimeoutSeconds']};
for(const type of ['context','network','auth','service']){
 const specs=[['enabled','boolean'],['action','string'],['matchMode','string'],['caseSensitive','boolean'],['triggerPatterns','string'],['execution.composerRetryAttempts','integer'],['execution.composerRetryIntervalSeconds','number'],['execution.uiTimeoutSeconds','number']];
 if(type==='context')specs.push(['compactObservationSeconds','number']);
 if(type==='network')specs.push(['retry.initialSeconds','number'],['retry.maxSeconds','number'],['retry.maxAttempts','integer']);
 if(type==='service')specs.push(['retry.intervalSeconds','number'],['retry.maxAttempts','integer']);
 for(const [name,valueType] of specs){
  const leaf=name.replace(/^(execution|retry)[.]/,''),label=(name.startsWith('retry.')?'retry'+leaf[0].toUpperCase()+leaf.slice(1):leaf)+(leaf==='triggerPatterns'?'Json':''),id=type+label[0].toUpperCase()+label.slice(1),keys=['exceptionPolicies',type,...name.split('.')],legacyKeys=type==='context'?contextAliases[name]:undefined;
  const field={id,keys,type:valueType,internal:true,legacyKeys};fields.push(field);byId.set(id,field);
  if(legacyKeys){const old=fields.find(f=>!f.internal&&f.keys.join('.')===legacyKeys.join('.'));old.newKeys=keys;field.newKeys=keys;}
 }
}
for(const [name,type] of [['enabled','boolean'],['intervalMode','string'],['scanMultiplier','integer'],['intervalSeconds','number']]){const field={id:'goalInspection'+name[0].toUpperCase()+name.slice(1),keys:['goalInspection',name],type,internal:true};fields.push(field);byId.set(field.id,field);}
for(const field of fields)field.internal=true;
for(const id of ['language','enabled','stopHookEnabled','postModelRequestHookEnabled','goalModeOnly','maxFailureAgeDays','scanEnabled','scanIntervalSeconds','matchMode','caseSensitive','triggerPatternsJson','resumeGoalAfterCompact','waitForIdleSeconds','uiTimeoutSeconds','composerRetryAttempts','composerRetryIntervalSeconds','popupEntryEnabled','nativeSettingsEnabled','goalTestQuestion','goalTestExpectedAnswer','goalTestTimeoutSeconds'])byId.get(id).internal=false;
for(const field of fields)if(field.keys[0]==='exceptionPolicies'||field.keys[0]==='goalInspection')field.internal=false;
byId.get('notificationDurationSeconds').internal=false;
byId.get('language').enum=languages;
byId.get('goalInspectionIntervalMode').enum=['scan_multiple','independent'];
for(const field of fields.filter(value=>value.keys[0]==='exceptionPolicies')){
 const [,type,name]=field.keys;
 if(name==='action')field.enum=type==='context'?['compact_iq','notify','compact_only']:type==='network'?['backoff_iq','notify']:type==='service'?['fixed_iq','notify']:['notify'];
 if(name==='matchMode')field.enum=['contains','regex'];
}
const visibleFields=fields.filter(field=>!field.internal);
const legacyVisibleFields=visibleFields.filter(field=>!field.keys.includes('exceptionPolicies')&&!field.keys.includes('goalInspection'));
const policyFields=type=>fields.filter(field=>field.keys[0]==='exceptionPolicies'&&field.keys[1]===type).map(field=>field.id);
const layout={sections:[
 {title:'mechanism',fields:['language','enabled','stopHookEnabled','postModelRequestHookEnabled','goalModeOnly','maxFailureAgeDays','scanEnabled','scanIntervalSeconds','notificationDurationSeconds'],tools:['gtam_settings_open_popup']},
 {title:'common',fields:['matchMode','caseSensitive','triggerPatternsJson','waitForIdleSeconds','uiTimeoutSeconds','composerRetryAttempts','composerRetryIntervalSeconds']},
 {title:'context',fields:policyFields('context')},
 {title:'network',fields:policyFields('network')},
 {title:'auth',fields:policyFields('auth')},
 {title:'service',fields:policyFields('service')},
 {title:'test',fields:['goalTestQuestion','goalTestExpectedAnswer','goalTestTimeoutSeconds']},
 {title:'inspection',fields:fields.filter(field=>field.keys[0]==='goalInspection').map(field=>field.id)},
 {title:'records',fields:[]}
]};
function versionOf(loaded){return createHash('sha256').update('native-settings-v1\n'+loaded.file+'\n'+loaded.exists+'\n').update(loaded.bytes).digest('hex');}
const waitLimit=field=>field.id==='serviceRetryIntervalSeconds'?SERVICE_MAX_WAIT_SECONDS:MAX_WAIT_SECONDS;
function fieldText(field,words,popup=false){
 let title=words[field.id],description=words[field.id+'Help'];
 if(field.keys[0]==='exceptionPolicies'){
  const type=field.keys[1],name=field.keys.at(-1);
  const key=name==='matchMode'?'policyMatch':name;
  title=name==='enabled'?words.listen.replace('{event}',words[type]):words[key];
  if(popup){
   if(name==='enabled')title=words.eventEnabled;
   const help={enabled:'eventEnabledHelp',action:'eventActionHelp',triggerPatterns:'eventPatternsHelp',matchMode:'eventMatchHelp',intervalSeconds:'serviceHelp'};
   description=words[help[name]??name+'Help']??'';
  }else description=words[type]+words.separator+words[type+'Help'];
 }
 if(field.id==='goalInspectionEnabled')description=words.inspectionHelp;
 if(field.type==='number')description+=' '+words.cap.replaceAll('{max}',String(waitLimit(field)));
 return {title,description};
}
function popupLanguages(){
 const catalogs={};
 for(const tag of languages.slice(1)){
  const words=messages(tag);
  const labels=Object.fromEntries(visibleFields.map(field=>[field.id,fieldText(field,words,true)]));
  catalogs[tag]={words,labels};
 }
 return {system:resolveLanguage('auto'),catalogs,errorCodes:errorCodeCatalog()};
}
function settingSchema(field,words=messages()){
 return {type:field.type,...fieldText(field,words),...(field.type==='number'?{minimum:0}:{}),...(field.type==='integer'?{minimum:1}:{}),...(field.id==='notificationDurationSeconds'?{maximum:60}:{}),...(field.enum?{enum:field.enum}:{}),...(field.id==='matchMode'||field.id.endsWith('MatchMode')?{enum:['contains','regex']}:{}),...(field.id==='triggerPatternsJson'||field.id.endsWith('TriggerPatternsJson')?{contentMediaType:'application/json'}:{})};
}
function schemaOf(activeFields,words){
 const properties=Object.fromEntries(activeFields.map(field=>[field.id,settingSchema(field,words)]));
 return {type:'object',title:'GTAM '+words.heading,description:words.intro,properties,required:activeFields.map(field=>field.id),additionalProperties:false};
}
function readSettings(file=configPath(),{popup=false}={}){
 const loaded=loadConfig(file),settings=normaliseConfig(loaded.raw,{newFile:!loaded.exists}),values={};
 const legacy=loaded.exists&&loaded.raw.exceptionPolicies&&(loaded.raw.configSchemaVersion??1)<2;
 const activeFields=legacy&&!popup?legacyVisibleFields:visibleFields;
 for(const field of activeFields){let value=field.keys.reduce((current,key)=>current?.[key],settings);if(field.id==='triggerPatternsJson'||field.id.endsWith('TriggerPatternsJson'))value=JSON.stringify(value);else if(field.id==='inputIdleSeconds')value??=2;else if(field.id.endsWith('ExpectedAnswer'))value=String(value);if(field.type==='number'||field.type==='integer')value=Number(value);if(typeof value!==(field.type==='integer'?'number':field.type)||typeof value==='number'&&!Number.isFinite(value))throw new Error('settings_invalid_current_value: '+field.id);values[field.id]=value;}
 const words=messages(values.language);
 const sections=layout.sections.map(section=>({...section,title:words[section.title]}));
 return {schema:schemaOf(activeFields,words),values,version:versionOf(loaded),layout:{sections},origins:settings.policyOrigins,warnings:settings.policyWarnings};
}
function readNativeSettings(file=configPath()){
 const packet=readSettings(file),allProperties=packet.schema.properties,showNative=packet.values.nativeSettingsEnabled===true,activeIds=new Set(['popupEntryEnabled','nativeSettingsEnabled']);
 if(showNative)for(const section of packet.layout.sections)for(const property of section.fields)activeIds.add(property);
 const properties=Object.fromEntries(Object.entries(allProperties).filter(([id])=>activeIds.has(id))),values=Object.fromEntries(Object.entries(packet.values).filter(([id])=>activeIds.has(id))),schema={type:packet.schema.type,properties,required:Object.keys(properties)};
 const entryItems=[];if(packet.values.popupEntryEnabled===true)entryItems.push({kind:'tool',tool:'gtam_settings_open_popup'});entryItems.push({kind:'property',property:'popupEntryEnabled'});
 const words=messages(packet.values.language);
 const nativeGroups=[{kind:'group',title:words.entry,items:entryItems},{kind:'group',title:showNative?words.expanded:words.collapsed,items:[{kind:'property',property:'nativeSettingsEnabled'}]}];
 if(showNative)nativeGroups.push(...packet.layout.sections.map(section=>({kind:'group',title:section.title,items:section.fields.filter(property=>properties[property]&&property!=='nativeSettingsEnabled').map(property=>({kind:'property',property}))})));
 return {schema,values,layout:nativeGroups};
}
function decode(field,value){
 if(field.id==='language'&&!languages.includes(value))throw new Error('settings_invalid_language');
 if(typeof value!==(field.type==='integer'?'number':field.type)||typeof value==='number'&&(!Number.isFinite(value)||value<0||field.id!=='inputIdleSeconds'&&value===0)||field.type==='integer'&&!Number.isSafeInteger(value))throw new Error('settings_invalid_value: '+field.id);
 if(field.keys.at(-1)==='triggerPatterns'){try{value=JSON.parse(value);}catch{throw new Error('settings_invalid_patterns_json');}if(!Array.isArray(value)||value.some(item=>typeof item!=='string'))throw new Error('settings_invalid_patterns_json');}
 return field.type==='number'?Math.min(value,waitLimit(field)):value;
}
function hasPath(raw,keys){for(const key of keys){if(!raw||!Object.hasOwn(raw,key))return false;raw=raw[key];}return true;}
function writePath(raw,keys,value,remove=false){let parent=raw;for(const key of keys.slice(0,-1)){if(parent[key]===undefined){if(remove)return;parent[key]={};}if(!parent[key]||typeof parent[key]!=='object'||Array.isArray(parent[key]))throw new Error('settings_invalid_current_file');parent=parent[key];}if(remove)delete parent[keys.at(-1)];else parent[keys.at(-1)]=value;}
function groupOf(field){return (field.newKeys??field.keys).join('.');}
function patchFields(raw,set,unset){
 const changes=new Map(),removals=new Map();
 for(const [id,input] of Object.entries(set)){const field=byId.get(id),decoded=decode(field,input),value=id==='resumeGoalAfterCompact'?(decoded?'compact_iq':'compact_only'):decoded,group=groupOf(field),existing=changes.get(group);if(existing&&JSON.stringify(existing.value)!==JSON.stringify(value))throw new Error('settings_alias_conflict');if(!existing||field.internal)changes.set(group,{field,value,decoded});}
 for(const id of unset){const field=byId.get(id),group=groupOf(field);if(changes.has(group))throw new Error('settings_alias_conflict');removals.set(group,field);}
 for(const field of removals.values()){writePath(raw,field.keys,null,true);if(field.newKeys)writePath(raw,field.newKeys,null,true);if(field.legacyKeys)writePath(raw,field.legacyKeys,null,true);}
 for(const {field,value,decoded} of changes.values()){
  // compact_only is a legacy read state, never a newly persisted action enum.
  if(field.id==='resumeGoalAfterCompact'&&!decoded){writePath(raw,field.newKeys,null,true);writePath(raw,field.keys,false);continue;}
  const keys=field.newKeys&&hasPath(raw,field.newKeys)?field.newKeys:field.keys;writePath(raw,keys,keys===field.newKeys?value:decoded);
 }
}
function updateSettings(args,file=configPath()){
 if(!args||typeof args.expectedVersion!=='string'||!args.expectedVersion||Object.keys(args).some(key=>!['expectedVersion','set','unset'].includes(key)))throw new Error('settings_invalid_patch');
 const set=args.set??{},unset=args.unset??[];
 if(!set||typeof set!=='object'||Array.isArray(set)||!Array.isArray(unset)||unset.some(key=>typeof key!=='string')||[...Object.keys(set),...unset].some(key=>!byId.has(key))||unset.some(key=>Object.hasOwn(set,key)))throw new Error('settings_invalid_patch');
 file=path.resolve(file);fs.mkdirSync(path.dirname(file),{recursive:true});const release=acquireLock(file+'.settings.lock');if(!release)throw new Error('settings_busy');let temp;
 try{
  const current=loadConfig(file),effective=normaliseConfig(current.raw,{newFile:!current.exists});if(versionOf(current)!==args.expectedVersion)throw new Error('settings_conflict: 配置已变化，请重新载入后保存。');
  if(current.exists){const stat=fs.lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1)throw new Error('settings_file_not_regular');}
  if(!Object.keys(set).length&&!unset.length)return readSettings(file);
  const raw=structuredClone(current.raw);if(!raw||typeof raw!=='object'||Array.isArray(raw))throw new Error('settings_invalid_current_file');
  if(current.exists&&(raw.configSchemaVersion??1)<2&&!Object.hasOwn(raw,'enabled')&&!unset.includes('enabled'))raw.enabled=effective.enabled;
  raw.configSchemaVersion=2;patchFields(raw,set,unset);
  for(const field of fields)if(field.type==='number'&&hasPath(raw,field.keys)){const value=field.keys.reduce((parent,key)=>parent[key],raw);if(typeof value==='number'&&Number.isFinite(value)&&value>waitLimit(field))writePath(raw,field.keys,waitLimit(field));}
  const merged=normaliseConfig(raw);
  const validation=Object.values(matchBatches('',merged.exceptionPolicies,{validateOnly:true}));if(validation.includes('invalid'))throw new Error('settings_invalid_regex');if(validation.includes('timeout'))throw new Error('settings_regex_timeout');
  if(versionOf(loadConfig(file))!==args.expectedVersion)throw new Error('settings_conflict: 配置已变化，请重新载入后保存。');
  temp=file+'.'+randomUUID()+'.tmp';const fd=fs.openSync(temp,'wx',0o600);try{fs.writeFileSync(fd,JSON.stringify(raw,null,2)+'\n','utf8');fs.fsyncSync(fd);}finally{fs.closeSync(fd);}fs.renameSync(temp,file);temp=null;
  return readSettings(file);
 }finally{if(temp&&fs.existsSync(temp))fs.unlinkSync(temp);release();}
}
const capabilities={readTool:'compact_trigger_settings_read',updateTool:'compact_trigger_settings_update'};
const toolMeta={ui:{visibility:['app']}};
const settingsReadOutputSchema={type:'object',properties:{schema:{type:'object'},values:{type:'object'},layout:{type:'array',items:{type:'object'}}},required:['schema','values']};
const settingsUpdateOutputSchema={type:'object',properties:{values:{type:'object'}},required:['values']};
const settingsUpdateInputSchema={type:'object',properties:{set:{type:'object',properties:Object.fromEntries(visibleFields.map(field=>[field.id,settingSchema(field)])),minProperties:1,additionalProperties:false}},required:['set'],additionalProperties:false};
const settingsPopupTool={name:'gtam_settings_open_popup',title:'打开完整设置弹窗（长文本编辑）',description:'在独立窗口打开完整参数设置，可编辑较长的智商测试题和多行触发规则。',inputSchema:{type:'object',properties:{},additionalProperties:false},outputSchema:{type:'object',properties:{opened:{type:'boolean'}},required:['opened'],additionalProperties:false},annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false,title:'打开完整设置弹窗（长文本编辑）'},_meta:toolMeta};
const settingsTools=[
 {name:'compact_trigger_settings_read',description:'Read plugin preferences for the native settings interface.',inputSchema:{type:'object',properties:{},additionalProperties:false},outputSchema:settingsReadOutputSchema,annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false},_meta:toolMeta},
 {name:'compact_trigger_settings_update',description:'Save validated user edits from the native settings interface.',inputSchema:settingsUpdateInputSchema,outputSchema:settingsUpdateOutputSchema,annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false},_meta:toolMeta}
];
function callSettingsTool(name,args){try{if(name==='compact_trigger_settings_read')return {content:[],structuredContent:readNativeSettings()};if(!args||typeof args!=='object'||Array.isArray(args)||Object.keys(args).length!==1||!Object.hasOwn(args,'set')||!args.set||typeof args.set!=='object'||Array.isArray(args.set)||Object.keys(args.set).length===0)throw new Error('settings_invalid_patch');const file=configPath(),current=readSettings(file),saved=updateSettings({expectedVersion:current.version,set:args.set},file);return {content:[],structuredContent:{values:saved.values}};}catch(error){return {isError:true,content:[{type:'text',text:error.message}]};}}
function localizedTools(){
 const words=messages(configuredLanguage());
 const popup={...settingsPopupTool,title:words.open,description:words.openHelp,annotations:{...settingsPopupTool.annotations,title:words.open}};
 const set={...settingsUpdateInputSchema.properties.set,properties:schemaOf(visibleFields,words).properties};
 const update={...settingsTools[1],inputSchema:{...settingsUpdateInputSchema,properties:{set}}};
 return [settingsTools[0],update,popup];
}
function configuredLanguage(){
 try{return loadConfig().raw.settingsUi?.language;}catch{return 'auto';}
}
module.exports={localizedTools,configuredLanguage,popupLanguages,readSettings,readNativeSettings,updateSettings,capabilities,settingsPopupTool,settingsTools,callSettingsTool};
