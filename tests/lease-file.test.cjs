const fs=require("node:fs"),path=require("node:path"),os=require("node:os"),crypto=require("node:crypto"),{fork,spawn}=require("node:child_process"),{once}=require("node:events");
const {acquireLease,readLease}=require("../lib/task-state.cjs"),{operateLeaseFile}=require("../lib/lease-file.cjs");
const owner=pid=>({pid,createdAt:String(pid),parentPid:1,executable:process.execPath});
if(process.argv[2]==="worker"){
 process.once("message",async()=>{try{const lease=await acquireLease(process.argv[3],{owner:owner(process.pid),probe:async()=>({status:"live"})});if(lease)process.once("message",async()=>{await lease.release();process.exit(0);});process.send({acquired:Boolean(lease),nonce:lease?.nonce},()=>{if(!lease)process.exit(0);});}catch(error){process.send({error:error.message},()=>process.exit(1));}});
}else{
 const test=require("node:test"),assert=require("node:assert/strict");
 function fixture(t){const parent=fs.realpathSync(os.tmpdir()),root=fs.mkdtempSync(path.join(parent,"gtam-lease-file-")),file=path.join(root,"lease.json");t.after(()=>{assert.equal(path.dirname(fs.realpathSync(root)),parent);assert.equal(fs.lstatSync(root).isSymbolicLink(),false);fs.rmSync(root,{recursive:true,force:true});});return {root,file};}
 async function stop(child){if(child.exitCode===null&&child.signalCode===null){child.kill();await once(child,"exit");}}
 test("five actual processes publish exactly one lease and only its owner releases it",{timeout:20000},async t=>{
  const f=fixture(t),children=Array.from({length:5},()=>fork(__filename,["worker",f.file],{windowsHide:true,stdio:["ignore","ignore","inherit","ipc"]}));t.after(async()=>{for(const child of children)await stop(child);});
  const results=children.map(child=>once(child,"message").then(([value])=>value));for(const child of children)child.send("start");const replies=await Promise.all(results);assert.ok(replies.every(reply=>!reply.error));assert.equal(replies.filter(reply=>reply.acquired).length,1);
  const index=replies.findIndex(reply=>reply.acquired);assert.equal(readLease(f.file).nonce,replies[index].nonce);const exited=once(children[index],"exit");children[index].send("release");await exited;assert.deepEqual(readLease(f.file),{kind:"missing"});
 });
 test("a stale nonce cannot replace or delete the current owner even after its death check completed",async t=>{
  const f=fixture(t),lease=await acquireLease(f.file,{owner:owner(100)}),replacement=await acquireLease(f.file,{owner:owner(101),probe:async()=>({status:"dead"})});t.after(()=>replacement.release());
  const before=fs.readFileSync(f.file);assert.equal(await operateLeaseFile(f.file,{operation:"acquire",expectedNonce:lease.nonce,expectedOwner:lease.owner,record:{nonce:"delayed",owner:owner(102)}}),false);assert.deepEqual(fs.readFileSync(f.file),before);assert.equal(await lease.release(),false);assert.deepEqual(fs.readFileSync(f.file),before);
 });
 test("native lease publication refuses junction parents without changing their targets",async t=>{
  const f=fixture(t),outside=path.join(f.root,"outside"),link=path.join(f.root,"linked");fs.mkdirSync(outside);fs.symlinkSync(outside,link,"junction");
  try{await assert.rejects(acquireLease(path.join(link,"lease.json"),{owner:owner(100)}),/lease_file_operation_failed/u);assert.deepEqual(fs.readdirSync(outside),[]);}finally{fs.rmdirSync(link);}
 });
 test("a native mutex timeout writes nothing and a dead mutex owner does not strand the lease",{timeout:15000},async t=>{
  const f=fixture(t),key=crypto.createHash("sha256").update(f.file.toLowerCase()).digest("hex").toUpperCase(),script=path.join(f.root,"hold-mutex.ps1");
  fs.writeFileSync(script,"$m = New-Object Threading.Mutex($false, 'Global\\GTAM-lease-"+key+"')\ntry { [void]$m.WaitOne(); [Console]::Out.WriteLine('held'); [Console]::Out.Flush(); [void][Console]::In.ReadLine() } finally { $m.ReleaseMutex(); $m.Dispose() }\n");
  const child=spawn("powershell.exe",["-NoProfile","-ExecutionPolicy","Bypass","-File",script],{windowsHide:true,stdio:["pipe","pipe","inherit"]});t.after(()=>stop(child));await once(child.stdout,"data");
  assert.equal(await acquireLease(f.file,{owner:owner(100)}),null);assert.equal(fs.existsSync(f.file),false);await stop(child);const lease=await acquireLease(f.file,{owner:owner(100)});assert.ok(lease);await lease.release();
 });
}
