const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {enterWriter,beginDrain,finishDrain,cancelDrain,writerFile,currentWriterOwner}=require("../lib/writer-state.cjs");
const {leaseFile,acquireLease}=require("../lib/task-state.cjs");
const owner=pid=>({pid,createdAt:String(pid),parentPid:1,executable:process.execPath});
function fixture(t){const parent=fs.realpathSync(os.tmpdir()),root=fs.mkdtempSync(path.join(parent,"gtam-writer-state-"));t.after(()=>{assert.equal(path.dirname(fs.realpathSync(root)),parent);assert.equal(fs.lstatSync(root).isSymbolicLink(),false);fs.rmSync(root,{recursive:true,force:true});});return root;}
test("only the active version registers entries and a drain blocks all new writers",async t=>{
 const root=fixture(t),entry=await enterWriter(root,{version:"0.12.0",owner:owner(100)});assert.equal(JSON.parse(fs.readFileSync(writerFile(root))).writerVersion,"0.12.0");
 await assert.rejects(enterWriter(root,{version:"0.13.0",owner:owner(101)}),/writer_version_mismatch/u);
 const transition=await beginDrain(root,{owner:owner(200),sourceVersion:"0.12.0",targetVersion:"0.13.0"});
 await assert.rejects(enterWriter(root,{version:"0.12.0",owner:owner(102)}),/writer_draining/u);
 await assert.rejects(finishDrain(root,{...transition,owner:owner(200),probe:async()=>({status:"live"})}),/writer_entries_active/u);
 assert.equal(await entry.release(),true);await finishDrain(root,{...transition,owner:owner(200),probe:async()=>({status:"dead"})});
 await assert.rejects(enterWriter(root,{version:"0.12.0",owner:owner(103)}),/writer_version_mismatch/u);const current=await enterWriter(root,{version:"0.13.0",owner:owner(104)});await current.release();
});
test("drain cancellation preserves the existing generation and an unrelated token cannot commit",async t=>{
 const root=fixture(t),entry=await enterWriter(root,{version:"0.12.0",owner:owner(100)});await entry.release();const before=fs.readFileSync(writerFile(root));
 const transition=await beginDrain(root,{owner:owner(200),sourceVersion:"0.12.0",targetVersion:"0.13.0"});
 await assert.rejects(finishDrain(root,{...transition,token:"wrong",owner:owner(200)}),/writer_transition_changed/u);
 await cancelDrain(root,{...transition,owner:owner(200)});assert.deepEqual(fs.readFileSync(writerFile(root)),before);
});
test("only verified dead entries are retired and unknown or damaged entries block activation",async t=>{
 const root=fixture(t),entry=await enterWriter(root,{version:"0.12.0",owner:owner(100)}),transition=await beginDrain(root,{owner:owner(200),sourceVersion:"0.12.0",targetVersion:"0.13.0"});
 await assert.rejects(finishDrain(root,{...transition,owner:owner(200),probe:async()=>({status:"unknown"})}),/writer_entries_unknown/u);
 const before=fs.readFileSync(entry.file);fs.writeFileSync(entry.file,"{broken");await assert.rejects(finishDrain(root,{...transition,owner:owner(200),probe:async()=>({status:"dead"})}),/writer_entries_unknown/u);fs.writeFileSync(entry.file,before);
 await finishDrain(root,{...transition,owner:owner(200),probe:async()=>({status:"dead"})});assert.equal(fs.existsSync(entry.file),false);assert.equal(JSON.parse(fs.readFileSync(writerFile(root))).writerVersion,"0.13.0");
});
test("an abandoned installer can be reconciled but a live or unknown installer cannot be replaced",async t=>{
 const root=fixture(t),transition=await beginDrain(root,{owner:owner(200),sourceVersion:"none",targetVersion:"0.13.0"});
 for(const status of ["live","unknown"])await assert.rejects(beginDrain(root,{owner:owner(201),sourceVersion:"none",targetVersion:"0.13.0",probe:async()=>({status})}),/writer_transition_active/u);
 const replacement=await beginDrain(root,{owner:owner(201),sourceVersion:"none",targetVersion:"0.13.0",probe:async()=>({status:"dead"})});assert.notEqual(replacement.token,transition.token);await cancelDrain(root,{...replacement,owner:owner(201)});assert.equal(fs.existsSync(writerFile(root)),false);
});
test("an unversioned live legacy monitor prevents first writer bootstrap",async t=>{
 const root=fixture(t);fs.writeFileSync(path.join(root,"monitor.lock"),JSON.stringify({pid:process.pid}));await assert.rejects(enterWriter(root,{version:"0.13.0",owner:owner(100)}),/writer_legacy_active/u);assert.equal(fs.existsSync(writerFile(root)),false);
});
test("a legacy session owner must drain before the first version marker is created",async t=>{
 const root=fixture(t),lease=await acquireLease(leaseFile(root,"old-session"),{owner:owner(100)});const before=fs.readFileSync(leaseFile(root,"old-session"));
 await assert.rejects(enterWriter(root,{version:"0.13.0",owner:owner(101),probe:async()=>({status:"live"})}),/writer_legacy_active/u);assert.deepEqual(fs.readFileSync(leaseFile(root,"old-session")),before);assert.equal(fs.existsSync(writerFile(root)),false);await lease.release();
});
test("two versions racing first registration cannot both become active writers",async t=>{
 const root=fixture(t),identity=await currentWriterOwner(),results=await Promise.allSettled(["0.12.0","0.13.0"].map(version=>enterWriter(root,{owner:identity,version})));
 try{assert.equal(results.filter(result=>result.status==="fulfilled").length,1);assert.match(results.find(result=>result.status==="rejected").reason.message,/writer_version_mismatch/u);}finally{for(const result of results)if(result.status==="fulfilled")await result.value.release();}
});
