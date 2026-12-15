const {openSettingsWindow}=require('../lib/settings-window.cjs');
const {enterWriter,currentWriterOwner}=require('../lib/writer-state.cjs'),{dataRoot}=require('../lib/runtime.cjs');
const version=require('../.codex-plugin/plugin.json').version;
const projectRoot=process.env.GTAM_PROJECT_ROOT||null;
let writer;
process.once('beforeExit',async()=>{try{await writer?.release();}catch(error){process.stderr.write(error.message+'\n');}});
currentWriterOwner().then(owner=>enterWriter(dataRoot,{owner,version})).then(entry=>{writer=entry;return openSettingsWindow({projectRoot});}).catch(error=>{process.stderr.write(error.message+'\n');process.exitCode=1;});
