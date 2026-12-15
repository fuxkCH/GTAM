const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {writeJson,readJson}=require("../lib/recovery.cjs");
function fixture(t){const parent=fs.realpathSync(os.tmpdir()),root=fs.mkdtempSync(path.join(parent,"gtam-recovery-files-")),file=path.join(root,"pending.json");t.after(()=>{assert.equal(path.dirname(fs.realpathSync(root)),parent);assert.equal(fs.lstatSync(root).isSymbolicLink(),false);fs.rmSync(root,{recursive:true,force:true});});return {root,file};}
test("a short Windows rename conflict retries before publishing the complete recovery record",t=>{
 const f=fixture(t);writeJson(f.file,{id:"previous"});const rename=fs.renameSync;let calls=0;
 t.mock.method(fs,"renameSync",(...args)=>{if(++calls<3)throw Object.assign(new Error("sharing conflict"),{code:"EPERM"});return rename(...args);});
 writeJson(f.file,{id:"next"});assert.equal(calls,3);assert.deepEqual(readJson(f.file),{id:"next"});assert.deepEqual(fs.readdirSync(f.root),["pending.json"]);
});
test("a persistent rename conflict is bounded and leaves the previous record without temporary debris",t=>{
 const f=fixture(t);writeJson(f.file,{id:"previous"});let calls=0;
 t.mock.method(fs,"renameSync",()=>{calls++;throw Object.assign(new Error("sharing conflict"),{code:"EPERM"});});
 assert.throws(()=>writeJson(f.file,{id:"next"}),{code:"EPERM"});assert.equal(calls,3);assert.deepEqual(readJson(f.file),{id:"previous"});assert.deepEqual(fs.readdirSync(f.root),["pending.json"]);
});
test("a non-transient rename error is returned immediately and cleans only its own temporary file",t=>{
 const f=fixture(t);fs.writeFileSync(path.join(f.root,"keep.tmp"),"unrelated");let calls=0;
 t.mock.method(fs,"renameSync",()=>{calls++;throw Object.assign(new Error("access denied"),{code:"EACCES"});});
 assert.throws(()=>writeJson(f.file,{id:"next"}),{code:"EACCES"});assert.equal(calls,1);assert.deepEqual(fs.readdirSync(f.root),["keep.tmp"]);
});
