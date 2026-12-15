const test=require("node:test");
const assert=require("node:assert/strict");
const {EventEmitter}=require("node:events");
const {waitForIdle}=require("../lib/thread-events.cjs");
test("completion is observed from storage events after the caller turn has ended",async()=>{
 let active=true,reads=0,closed=false,notify;
 const watcher=new EventEmitter();watcher.close=()=>closed=true;
 const read=async()=>{reads++;return {thread:{status:{type:active?"active":"idle"}}};};
 const waiting=waitForIdle(read,"source",{timeoutMs:1000,root:"test",watch:(root,listener)=>{notify=listener;return watcher;}});
 await new Promise(resolve=>setImmediate(resolve));
 const initialReads=reads;notify("change","unrelated.json");notify("change","logs_2.sqlite-wal");await new Promise(resolve=>setImmediate(resolve));assert.equal(reads,initialReads);
 active=false;notify("change","thread_history_1.sqlite-wal");
 assert.equal(await waiting,true);assert.equal(closed,true);
});
test("a completion between the initial read and watch registration is not missed",async()=>{
 let active=true,closed=false;
 const watcher=new EventEmitter();watcher.close=()=>closed=true;
 const result=await waitForIdle(async()=>({thread:{status:{type:active?"active":"idle"}}}),"source",{timeoutMs:1000,root:"test",watch:()=>{active=false;return watcher;}});
 assert.equal(result,true);assert.equal(closed,true);
});
test("an unfinished chat times out and releases its event subscription",async()=>{
 let closed=false;const watcher=new EventEmitter();watcher.close=()=>closed=true;
 assert.equal(await waitForIdle(async()=>({thread:{status:{type:"active"}}}),"source",{timeoutMs:5,root:"test",watch:()=>watcher}),false);
 assert.equal(closed,true);
});
test("a rollout completion wakes a finished test even when the SQLite directory emits nothing",async t=>{
 const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
 const root=fs.mkdtempSync(path.join(os.tmpdir(),"compact-rollout-watch-"));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const listeners=[],closed=[];let active=true;
 const result=waitForIdle(async()=>({thread:{status:{type:active?"active":"idle"}}}),"source",{root,rolloutPath:path.join(root,"source.jsonl"),timeoutMs:1000,watch:(directory,listener)=>{listeners.push(listener);const watcher=new EventEmitter();watcher.close=()=>closed.push(directory);return watcher;}});
 await new Promise(resolve=>setImmediate(resolve));assert.equal(listeners.length,2);
 active=false;listeners[1]("change","source.jsonl");assert.equal(await result,true);assert.equal(closed.length,2);
});
