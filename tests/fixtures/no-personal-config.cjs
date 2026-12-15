// Run settings regressions with --require so a fixture cannot read live config.
const fs=require('node:fs'),path=require('node:path'),{fileURLToPath}=require('node:url');
const root=fs.realpathSync(path.resolve(__dirname,'../..')).toLowerCase();
function guard(file){
 if(typeof file!=='string'&&!Buffer.isBuffer(file)&&!(file instanceof URL))return;
 const resolved=path.resolve(file instanceof URL?fileURLToPath(file):String(file));
 if(path.basename(resolved).toLowerCase()!=='config.json')return;
 let parent;try{parent=fs.realpathSync(path.dirname(resolved)).toLowerCase();}catch{return;}
 if(parent===root)throw new Error('test_personal_plugin_config_access_forbidden');
}
for(const name of ['readFileSync','openSync']){
 const original=fs[name];fs[name]=function(file,...args){guard(file);return original.call(this,file,...args);};
}
