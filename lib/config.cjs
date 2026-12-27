const fs=require('node:fs'),path=require('node:path');
const {languages}=require('./i18n.cjs');
const defaults=require('../config.defaults.json');
const {effectivePolicies,deadlineAfter,MAX_WAIT_SECONDS,SERVICE_MAX_WAIT_SECONDS}=require('./exception-policy.cjs');
const root=path.resolve(__dirname,'..');
function configPath(){return process.env.COMPACT_TRIGGER_CONFIG||path.join(process.env.USERPROFILE,'plugins/compact-on-trigger/config.json');}
function loadConfig(file=configPath()){
 file=path.resolve(file);const exists=fs.existsSync(file),source=exists?file:path.join(root,'config.defaults.json');
 let bytes;try{bytes=fs.readFileSync(source);}catch(error){if(error.code!=='ENOENT')throw error;bytes=Buffer.from('{}');}
 return {file,exists,bytes,raw:exists?JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/u,'')):{}};
}
function normaliseConfig(raw,{newFile=false}={}){
 object(raw);if(raw.configSchemaVersion!==undefined&&(!Number.isSafeInteger(raw.configSchemaVersion)||raw.configSchemaVersion<1||raw.configSchemaVersion>2))throw new Error('unsupported_config_version');
 if(raw.exceptionPolicies!==undefined){object(raw.exceptionPolicies);for(const type of ['context','network','auth','service'])if(raw.exceptionPolicies[type]!==undefined){const p=raw.exceptionPolicies[type];object(p);if(p.execution!==undefined)object(p.execution);if(p.retry!==undefined)object(p.retry);}}
 if(raw.settingsUi!==undefined)object(raw.settingsUi);
 if(raw.goalTest!==undefined)object(raw.goalTest);if(raw.goalInspection!==undefined)object(raw.goalInspection);
 const result={...structuredClone(defaults),...raw,configSchemaVersion:2},resolved=effectivePolicies(raw,defaults);result.exceptionPolicies=resolved.policies;result.policyOrigins=resolved.origins;result.policyWarnings=resolved.warnings;
 // Existing v1 files inherited enabled:false; missing files used the template.
 if(!newFile&&(raw.configSchemaVersion??1)<2&&!Object.hasOwn(raw,'enabled'))result.enabled=false;
 result.goalTest={...defaults.goalTest,...raw.goalTest};result.goalInspection={...defaults.goalInspection,...raw.goalInspection};result.settingsUi={...defaults.settingsUi,...raw.settingsUi};
 if(!languages.includes(result.settingsUi.language))result.settingsUi.language='auto';
 integer(result.maxFailureAgeDays,'invalid_failure_age_days');
 integer(result.notificationDurationSeconds,'invalid_notification_duration');if(result.notificationDurationSeconds>60)throw new Error('invalid_notification_duration');
 const context=result.exceptionPolicies.context;for(const key of ['matchMode','caseSensitive','triggerPatterns','compactObservationSeconds'])result[key]=context[key];Object.assign(result,context.execution);result.resumeGoalAfterCompact=context.action==='compact_iq';
 for(const name of ['enabled','stopHookEnabled','postModelRequestHookEnabled','scanEnabled','goalModeOnly','resumeGoalAfterCompact'])boolean(result[name]);boolean(result.settingsUi.popupEntryEnabled);boolean(result.settingsUi.nativeSettingsEnabled);
 const durationErrors={compactObservationSeconds:'invalid_compact_observation_seconds',composerRetryIntervalSeconds:'invalid_composer_retry_configuration'};
 for(const name of ['scanIntervalSeconds','waitForIdleSeconds','completionTimeoutSeconds','compactObservationSeconds','uiTimeoutSeconds','composerRetryIntervalSeconds'])result[name]=duration(result[name],durationErrors[name]);
 integer(result.composerRetryAttempts,'invalid_composer_retry_configuration');if(result.inputIdleSeconds!==0)result.inputIdleSeconds=duration(result.inputIdleSeconds);
 for(const [type,p] of Object.entries(result.exceptionPolicies)){
  boolean(p.enabled);boolean(p.caseSensitive);if(!['contains','regex'].includes(p.matchMode))throw new Error('invalid_match_mode');if(!Array.isArray(p.triggerPatterns)||p.triggerPatterns.some(v=>typeof v!=='string'))throw new Error('invalid_trigger_patterns');
  const allowed={context:['compact_iq','notify'],network:['backoff_iq','notify'],auth:['notify'],service:['fixed_iq','notify']}[type];if(!allowed.includes(p.action)&&!(type==='context'&&p.action==='compact_only'&&resolved.origins['context.action']==='legacy'))throw new Error('invalid_exception_action');
  integer(p.execution.composerRetryAttempts);p.execution.composerRetryIntervalSeconds=duration(p.execution.composerRetryIntervalSeconds);p.execution.uiTimeoutSeconds=duration(p.execution.uiTimeoutSeconds);if(type==='context')p.compactObservationSeconds=duration(p.compactObservationSeconds);
  if(p.retry){integer(p.retry.maxAttempts);if(type==='network'){p.retry.initialSeconds=duration(p.retry.initialSeconds);p.retry.maxSeconds=duration(p.retry.maxSeconds);if(p.retry.maxSeconds<p.retry.initialSeconds)throw new Error('invalid_retry_range');}else p.retry.intervalSeconds=Math.min(SERVICE_MAX_WAIT_SECONDS,duration(p.retry.intervalSeconds));}
 }
 if(typeof result.goalTest.question!=='string'||!result.goalTest.question.trim()||!['string','number'].includes(typeof result.goalTest.expectedAnswer)||!String(result.goalTest.expectedAnswer).trim()||typeof result.goalTest.expectedAnswer==='number'&&!Number.isFinite(result.goalTest.expectedAnswer))throw new Error('invalid_goal_test_configuration');result.goalTest.timeoutSeconds=duration(result.goalTest.timeoutSeconds);
 const inspection=result.goalInspection;boolean(inspection.enabled);if(!['scan_multiple','independent'].includes(inspection.intervalMode))throw new Error('invalid_inspection_interval_mode');integer(inspection.scanMultiplier);inspection.intervalSeconds=duration(inspection.intervalSeconds);duration(result.scanIntervalSeconds*inspection.scanMultiplier);
 return result;
}
function object(value){if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('invalid_config_object');}
function boolean(value){if(typeof value!=='boolean')throw new Error('invalid_config_boolean');}
function integer(value,code='invalid_config_integer'){if(!Number.isSafeInteger(value)||value<1)throw new Error(code);}
function duration(value,code){try{deadlineAfter(Date.now(),value);}catch(error){throw code?new Error(code):error;}return Math.min(value,MAX_WAIT_SECONDS);}
function config(file=configPath()){const loaded=loadConfig(file);return normaliseConfig(loaded.raw,{newFile:!loaded.exists});}
module.exports={config,configPath,loadConfig,normaliseConfig};
