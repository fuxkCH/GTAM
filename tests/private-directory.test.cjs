const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{execFileSync}=require('node:child_process');
const {createPrivateDirectory}=require('../lib/control-server.cjs');
function fixture(t){const root=fs.mkdtempSync(path.join(os.tmpdir(),'ca-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));return root;}
test('the real Windows helper creates the exact protected owner-only ACL required by native control sockets',{skip:process.platform!=='win32'},async t=>{
 const root=fixture(t),directory=path.join(root,'private'),result=await createPrivateDirectory(directory,10000);
 assert.equal(result.protected,true);assert.ok(result.ownerSid);assert.deepEqual(result.allowedSids,[result.ownerSid]);assert.equal(fs.statSync(directory).isDirectory(),true);
});
test('an existing directory is refused without changing its contents or access rules',{skip:process.platform!=='win32'},async t=>{
 const directory=fixture(t),file=path.join(directory,'keep.txt');fs.writeFileSync(file,'preserve');
 const acl=()=>execFileSync('icacls.exe',[directory],{encoding:'utf8',windowsHide:true});const before=acl();
 await assert.rejects(createPrivateDirectory(directory,10000),/already_exists/);assert.equal(fs.readFileSync(file,'utf8'),'preserve');assert.equal(acl(),before);
});
test('a junction is refused and its target remains untouched',{skip:process.platform!=='win32'},async t=>{
 const root=fixture(t),target=path.join(root,'target'),link=path.join(root,'link');fs.mkdirSync(target);fs.writeFileSync(path.join(target,'keep.txt'),'preserve');fs.symlinkSync(target,link,'junction');
 await assert.rejects(createPrivateDirectory(link,10000),/already_exists/);assert.equal(fs.readFileSync(path.join(target,'keep.txt'),'utf8'),'preserve');
});
