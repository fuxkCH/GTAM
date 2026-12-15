// Isolated process fixture: hold only execution; discovery still uses the real runtime and task files.
const fs=require('node:fs'),path=require('node:path');
const root=process.env.GTAM_QUEUE_FIXTURE;
if(!root||path.resolve(root)!==path.resolve(process.env.COMPACT_TRIGGER_DATA||'')||!path.basename(root).startsWith('gtam-monitor-queue-'))throw new Error('isolated_queue_fixture_required');
const {Recovery,writeJson}=require('../../lib/recovery.cjs'),recover=Recovery.prototype.recover;
Recovery.prototype.recover=async function(id,options){
 if(options?.registerOnly)return recover.call(this,id,options);
 const released=path.join(root,'release-'+id),completed=new Promise(resolve=>{const watcher=fs.watch(root,()=>{if(fs.existsSync(released)){watcher.close();resolve();}});if(fs.existsSync(released)){watcher.close();resolve();}});
 writeJson(path.join(root,'started-'+id+'.json'),{id});await completed;return {status:'deferred',reason:'isolated_fixture'};
};
