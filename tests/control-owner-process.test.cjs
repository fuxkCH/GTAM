const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{spawnSync}=require('node:child_process');
const ownerScript=path.resolve(__dirname,'../windows/control-owner.ps1');
function inspectWithMissingWmiPath(t,changedCreation=false){
 const parent=fs.realpathSync(os.tmpdir()),root=fs.mkdtempSync(path.join(parent,'gtam-control-process-'));
 t.after(()=>{assert.equal(path.dirname(fs.realpathSync(root)),parent);assert.equal(fs.lstatSync(root).isSymbolicLink(),false);fs.rmSync(root,{recursive:true});});
 const script=path.join(root,'inspect.ps1'),quote=value=>"'"+value.replaceAll("'","''")+"'";
 fs.writeFileSync(script,`$ErrorActionPreference = 'Stop'
$script:gtamOwnerQueries = 0
function Get-CimInstance {
 param($ClassName, $Filter)
 $script:gtamOwnerQueries++
 if ($script:gtamOwnerQueries -gt 1) { throw "control_owner_repeated_process_query" }
 $actual = @(CimCmdlets\\Get-CimInstance -ClassName $ClassName)
 foreach ($entry in $actual) {
  if ($entry.ProcessId -eq ${process.pid}) {
   [pscustomobject]@{ ProcessId=$entry.ProcessId; ParentProcessId=$entry.ParentProcessId; CreationDate=${changedCreation?'$entry.CreationDate.AddSeconds(-1)':'$entry.CreationDate'}; ExecutablePath=$null }
  } elseif (!$Filter) { $entry }
 }
}
. ${quote(ownerScript)}
exit $LASTEXITCODE
`);
 const result=spawnSync('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',script],{input:JSON.stringify({pid:process.pid}),windowsHide:true,encoding:'utf8',timeout:15000});
 if(result.error)throw result.error;
 assert.equal(result.stderr.trim(),'');
 return {code:result.status,receipt:JSON.parse(result.stdout.trim())};
}
test('owner inspection uses one WMI snapshot and recovers a missing executable from the same live process',{skip:process.platform!=='win32'},t=>{
 const {code,receipt}=inspectWithMissingWmiPath(t);
 assert.equal(code,0);assert.equal(receipt.ok,true);
 assert.equal(receipt.chain[0].executable?.toLowerCase(),process.execPath.toLowerCase());
});
test('owner inspection rejects a fallback executable from a changed process identity',{skip:process.platform!=='win32'},t=>{
 const {code,receipt}=inspectWithMissingWmiPath(t,true);
 assert.equal(code,1,JSON.stringify(receipt));assert.equal(receipt.ok,false);assert.match(receipt.reason,/control_owner_process_changed/);
});
