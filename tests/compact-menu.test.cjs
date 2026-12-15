const test=require('node:test'),assert=require('node:assert/strict');
const {compactUsingNative,selectCompactUsingNative}=require('../lib/desktop.cjs');
const receipt={menuOpened:true,inputTick:10,title:'Business',ownedCommand:'/compact'};
function fixture(){const calls=[];return {calls,native:async(action,title,config,guard)=>{calls.push({action,title,guard});return receipt;}};}
test('native semantic menu validation precedes one targeted activation while the composer is hidden',async()=>{
 const f=fixture(),result=await compactUsingNative('Business',{},f.native);
 assert.equal(result.commandAttempted,true);assert.equal(result.method,'Win32+UIAutomation+SendMessageTimeout');
 assert.deepEqual(f.calls.map(x=>x.action),['open-compact-menu','compact-menu-state','activate-compact-menu']);assert.equal(f.calls[1].guard.inputTick,10);
});
for(const reason of ['compact_menu_not_unique','compact_option_not_unique','selected_chat_changed','draft_present'])test(reason+' is refused before activation and cancels only the owned menu',async()=>{
 const f=fixture();await assert.rejects(compactUsingNative('Business',{},async(...args)=>{if(args[0]==='compact-menu-state')throw new Error(reason);return f.native(...args);}),e=>e.message===reason&&e.commandAttempted===false&&e.safeToRetry===true);
 assert.deepEqual(f.calls.map(x=>x.action),['open-compact-menu','cancel-compact-menu']);assert.equal(f.calls.at(-1).guard.ownedCommand,'/compact');
});
test('unsafe owned-menu cleanup never causes another send',async()=>{
 const f=fixture();await assert.rejects(compactUsingNative('Business',{},async(...args)=>{if(args[0]==='compact-menu-state')throw new Error('selected_chat_changed');if(args[0]==='cancel-compact-menu')throw new Error('owned_command_changed');return f.native(...args);}),e=>e.commandAttempted===false&&e.safeToRetry===false&&e.cleanupReason==='owned_command_changed');
 assert.ok(!f.calls.some(x=>x.action==='activate-compact-menu'));
});
test('already-open menu selection is guarded and never claims ownership for cleanup',async()=>{
 const f=fixture();await selectCompactUsingNative('Business',{},receipt,f.native);assert.deepEqual(f.calls.map(x=>x.action),['compact-menu-state','activate-compact-menu']);
});
