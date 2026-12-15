const fs=require('node:fs'),path=require('node:path'),{stripTypeScriptTypes}=require('node:module');
const source=fs.readFileSync(path.join(__dirname,'../ui/settings.ts'),'utf8');
const compiled=stripTypeScriptTypes(source,{mode:'strip'}).split(/\r?\n/u).map(line=>line.trimEnd()).join('\n');
const output='// Generated from settings.ts by scripts/build-settings-ui.cjs.\n(()=>{\n'+compiled+'\n})();\n';
const file=path.join(__dirname,'../ui/settings.js');
if(process.argv.includes('--check')){if(!fs.existsSync(file)||fs.readFileSync(file,'utf8').replace(/\r\n/gu,'\n')!==output)throw new Error('settings_ui_build_out_of_date');}else fs.writeFileSync(file,output,'utf8');
