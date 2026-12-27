const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {appendRecord}=require('../lib/test-records.cjs');
const {appendHookRecord}=require('../lib/hook-records.cjs');
const {testResultsResource,readTestResults}=require('../lib/test-results.cjs');
const playwright=process.env.COMPACT_SETTINGS_PLAYWRIGHT||path.join(os.homedir(),'.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright');

test('Open results app initializes, refreshes, isolates chats and reopens in a real browser',{skip:process.platform!=='win32'||!fs.existsSync(playwright),timeout:60000},async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'GTAM-results-browser-'));
 const {chromium}=require(playwright),browser=await chromium.launch({channel:'msedge',headless:true});
 t.after(async()=>{await browser.close();fs.rmSync(root,{recursive:true,force:true});});
 const page=await browser.newPage({viewport:{width:520,height:700}}),errors=[],calls=[];
 let threadId='source',language='zh-CN',failNext=false;
 page.on('pageerror',error=>errors.push(error.message));
 await page.route('**/*',route=>route.abort());
 await page.exposeFunction('readResults',async params=>{
  calls.push(params);
  assert.deepEqual(params,{name:'gtam_test_results_view',arguments:{}});
  if(failNext){failNext=false;return {isError:true};}
  return {structuredContent:readTestResults(root,threadId,{language,timeZone:'UTC'})};
 });
 await page.setContent(`<script>
  window.addEventListener('message',async event=>{
   const message=event.data;
   if(!message.id)return;
   let result;
   if(message.method==='ui/initialize'){
    result={protocolVersion:message.params.protocolVersion,hostInfo:{name:'test',version:'1'},hostCapabilities:{},hostContext:{theme:'light',styles:{variables:{'--color-background-primary':'rgb(225, 240, 225)'}}}};
   }else if(message.method==='tools/call')result=await window.readResults(message.params);
   else throw new Error('Unexpected host request '+message.method);
   event.source.postMessage({jsonrpc:'2.0',id:message.id,result},'*');
  });
 </script>`);
 const open=async()=>{
  await page.evaluate(html=>{
   document.querySelector('iframe')?.remove();
   const panel=document.createElement('iframe');panel.id='panel';panel.style='width:100%;height:640px;border:0';
   panel.srcdoc=html;document.body.append(panel);
  },testResultsResource(language).text);
  return page.frameLocator('#panel');
 };
 const record=(source,testId,passed,validity='valid',time='2026-12-07T02:04:06Z',answer)=>appendRecord({type:'test',sourceThreadId:source,threadId:testId,finishedAt:time,result:{passed,validity,answer,proofHash:testId}},root);
 record('source','test-1',true);record('other','test-2',false);
 let panel=await open();
 await panel.getByRole('cell',{name:'通过',exact:true}).waitFor();
 assert.equal(await panel.getByRole('columnheader').count(),3);
 assert.equal(await panel.locator('tbody tr').count(),1);
 assert.equal(await panel.locator('img').count(),0);
 assert.equal(await panel.locator('html').evaluate(element=>getComputedStyle(element).backgroundColor),'rgb(225, 240, 225)');
 record('source','test-3',false,'invalid','2026-12-07T02:06:06Z');
 await panel.getByRole('cell',{name:'未完成',exact:true}).waitFor({timeout:8000});
 assert.deepEqual(await panel.locator('#results tbody tr').allTextContents(),['智商测试2026-12-07 02:06:06未完成','智商测试2026-12-07 02:04:06通过']);
 failNext=true;
 await panel.getByRole('status').filter({hasText:'自动重试'}).waitFor({timeout:8000});
 await panel.getByRole('status').waitFor({state:'hidden',timeout:8000});
 panel=await open();
 await panel.getByRole('cell',{name:'未完成',exact:true}).waitFor();
 assert.equal(await panel.locator('tbody tr').count(),2);
 for(let minute=10;minute<20;minute++){
  appendHookRecord({threadId:'source',event:minute%2?'Stop':'PostModelRequest',errorCode:minute%2?'503':'Rate_LIMIT',status:minute===19?'failed':'no_match',finishedAt:'2026-12-07T02:'+minute+':00Z'},root);
 }
 record('source','test-answer',true,'valid','2026-12-07T02:21:00Z','21');
 await panel.getByRole('cell',{name:'答案 21：通过',exact:true}).waitFor({timeout:8000});
 assert.deepEqual(await panel.locator('#results thead th').allTextContents(),['事件','时间','结果']);
 assert.equal(await panel.locator('#results tbody tr').count(),10);
 assert.equal(await panel.locator('#older tbody tr').count(),3);
 assert.equal(await panel.locator('#older').getAttribute('open'),null);
 assert.deepEqual(await panel.locator('#results tbody tr').first().locator('td').allTextContents(),['智商测试','2026-12-07 02:21:00','答案 21：通过']);
 assert.deepEqual(await panel.locator('#results tbody tr').nth(1).locator('td').allTextContents(),['503','2026-12-07 02:19:00','失败']);
 assert.deepEqual(await panel.locator('#results tbody tr').nth(2).locator('td').allTextContents(),['Rate_LIMIT','2026-12-07 02:18:00','未匹配规则']);
 assert.equal(await panel.locator('#results tbody tr').nth(2).getAttribute('title'),'PostModelRequest');
 assert.ok(!(await panel.locator('#results tbody').textContent()).includes('PostModelRequest'));
 if(process.env.GTAM_RESULTS_SCREENSHOT){
  await panel.locator('html').evaluate(element=>element.style.setProperty('--color-background-primary','#fff'));
  await page.locator('#panel').screenshot({path:process.env.GTAM_RESULTS_SCREENSHOT});
 }
 await panel.getByText('更早记录（3）',{exact:true}).click();
 await panel.locator('#older tbody tr').last().waitFor({state:'visible'});
 record('source','test-markup',false,'valid','2026-12-07T02:22:00Z','<img src=x onerror=alert(1)>');
 await panel.getByRole('cell',{name:'答案 <img src=x onerror=alert(1)>：未通过',exact:true}).waitFor({timeout:8000});
 assert.equal(await panel.locator('img').count(),0);
 assert.equal(await panel.locator('#older').getAttribute('open'),'');
 assert.equal(await panel.locator('#older tbody tr').count(),4);
 assert.equal(await panel.locator('#results tbody tr').count(),10);
 assert.match(await panel.locator('#older tbody tr').last().textContent(),/02:04:06/u);
 await panel.getByText('更早记录（4）',{exact:true}).click();
 assert.equal(await panel.locator('#older tbody tr').first().isVisible(),false);
 panel=await open();
 await panel.getByRole('cell',{name:'答案 21：通过',exact:true}).waitFor();
 assert.equal(await panel.locator('#older').getAttribute('open'),null);
 threadId='other';language='en-US';panel=await open();
 await panel.getByRole('cell',{name:'Failed',exact:true}).waitFor();
 assert.equal(await panel.locator('tbody tr').count(),1);
 assert.deepEqual(await panel.getByRole('columnheader').allTextContents(),['Event','Time','Result']);
 await page.setViewportSize({width:340,height:700});
 assert.equal(await panel.locator('html').evaluate(element=>element.scrollWidth<=element.clientWidth),true);
 threadId='empty';panel=await open();
 await panel.getByText('No events yet.').waitFor();
 assert.equal(await panel.locator('#results').isVisible(),false);
 assert.deepEqual(errors,[]);assert.ok(calls.length>=7);
 assert.equal(fs.existsSync(path.join(root,'test-results')),false);
});
