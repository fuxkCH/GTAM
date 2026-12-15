const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{spawn}=require('node:child_process'),{once}=require('node:events'),readline=require('node:readline');
test('Isolated MCP does not claim the recovery before the exact source is supplied',{timeout:20000},async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'compact-worker-test-')),child=spawn(process.execPath,[path.join(__dirname,'fixtures/recovery-mcp.cjs')],{env:{...process.env,CODEX_HOME:root,COMPACT_TRIGGER_DATA:root},windowsHide:true,stdio:['pipe','pipe','pipe']}),closed=once(child,'close'),reader=readline.createInterface({input:child.stdout});child.stderr.resume();
 try{
  child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26'}})+String.fromCharCode(10));
  const [line]=await once(reader,'line');assert.equal(JSON.parse(line).id,1);
  assert.equal(fs.existsSync(path.join(root,'probe-worker-claim.json')),false);
 }finally{reader.close();child.kill();await closed;assert.equal(path.dirname(fs.realpathSync(root)),fs.realpathSync(os.tmpdir()));fs.rmSync(root,{recursive:true});}
});
