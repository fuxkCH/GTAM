const test=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path"),{DatabaseSync}=require("node:sqlite"),{execFileSync}=require("node:child_process");
function fixture(t) {
 const root=fs.mkdtempSync(path.join(os.tmpdir(),"compact-caller-"));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const state=new DatabaseSync(path.join(root,"state_5.sqlite"));state.exec("CREATE TABLE threads(id TEXT, archived INTEGER); INSERT INTO threads VALUES ('live',0),('archived',1),('valid-context',0)");state.close();
 const goals=new DatabaseSync(path.join(root,"goals_1.sqlite"));goals.exec("CREATE TABLE thread_goals(thread_id TEXT, updated_at_ms INTEGER); INSERT INTO thread_goals VALUES ('removed',300),('archived',200),('live',100)");goals.close();
 const call=(caller="")=>execFileSync(process.execPath,["-e","console.log(require("+JSON.stringify(path.resolve(__dirname,"../lib/runtime.cjs"))+").callerId())"],{windowsHide:true,encoding:"utf8",env:{...process.env,CODEX_THREAD_ID:caller,CODEX_HOME:root,COMPACT_TRIGGER_DATA:root}}).trim();
 return {root,call};
}
test("a deleted or archived remembered caller cannot disable the fallback scanner",t=>{
 const f=fixture(t);
 for(const sessionId of ["removed","archived"]){fs.writeFileSync(path.join(f.root,"context.json"),JSON.stringify({sessionId}));assert.equal(f.call(),"live");}
});
test("a live remembered caller remains preferred over unrelated Goal history",t=>{
 const f=fixture(t);fs.writeFileSync(path.join(f.root,"context.json"),JSON.stringify({sessionId:"valid-context"}));assert.equal(f.call(),"valid-context");
});
test("an expired environment caller also falls back instead of stranding the primary scanner",t=>{
 const f=fixture(t);assert.equal(f.call("removed"),"live");assert.equal(f.call("archived"),"live");assert.equal(f.call("valid-context"),"valid-context");
});
