const http=require('node:http'),fs=require('node:fs'),path=require('node:path'),{randomBytes}=require('node:crypto'),{spawn}=require('node:child_process');
const {messages,resolveLanguage}=require('./i18n.cjs');
const {configPath,loadConfig}=require('./config.cjs'),{readSettings,updateSettings,popupLanguages}=require('./settings.cjs');
const {readProjectFailures}=require('./project-failure-record.cjs');
const assets=new Map([['/',['settings.html','text/html; charset=utf-8']],['/settings.js',['settings.js','text/javascript; charset=utf-8']],['/settings.css',['settings.css','text/css; charset=utf-8']]]);
// 窗口每 30 秒保活；连续缺失四次后释放本窗口服务，避免关闭窗口留下常驻进程。
const heartbeatMilliseconds=30000,bodyLimit=65536;
function localizePage(html,file){
 let locale;
 try{locale=resolveLanguage(loadConfig(file).raw.settingsUi?.language);}catch{locale=resolveLanguage('auto');}
 const words=messages(locale);
 return html.replace(/\{\{(\w+)\}\}/gu,(_,key)=>{
  const value=key==='locale'?locale:words[key];
  return value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('"','&quot;');
 });
}
async function createSettingsServer({file=configPath(),projectRoot=null,idleMilliseconds=heartbeatMilliseconds*4}={}){
 if(!Number.isFinite(idleMilliseconds)||idleMilliseconds<=0)throw new Error('invalid_settings_idle_timeout');
 const token=randomBytes(32).toString('hex');let origin,timer,closing;
 const server=http.createServer(async(req,res)=>{
  const reply=(status,body,type='application/json; charset=utf-8')=>{res.writeHead(status,{'content-type':type,'cache-control':'no-store','x-content-type-options':'nosniff','referrer-policy':'no-referrer','content-security-policy':"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"});res.end(body===undefined?'':typeof body==='string'?body:JSON.stringify(body));};
  try{
   if(req.headers.host!==new URL(origin).host||req.headers.origin&&req.headers.origin!==origin)return reply(403,{error:'settings_access_denied'});
   const asset=assets.get(req.url);
   if(asset&&req.method==='GET'){
    const content=fs.readFileSync(path.join(__dirname,'../ui',asset[0]),'utf8');
    return reply(200,req.url==='/'?localizePage(content,file):content,asset[1]);
   }
   if(!['/api/settings','/api/languages','/api/failures','/api/ping','/api/close'].includes(req.url))return reply(404,{error:'settings_not_found'});
   if(req.headers['x-compact-settings-token']!==token)return reply(403,{error:'settings_access_denied'});
   if(req.method==='GET'&&req.url==='/api/languages')return reply(200,popupLanguages());
   if(req.method==='GET'&&req.url==='/api/settings'){touch();return reply(200,readSettings(file,{popup:true}));}
   if(req.method==='GET'&&req.url==='/api/failures'){touch();if(!projectRoot)return reply(200,{available:false,entries:[]});return reply(200,{available:true,...readProjectFailures(projectRoot)});}
   if(req.method!=='POST')return reply(405,{error:'settings_method_not_allowed'});
   if(req.headers.origin!==origin)return reply(403,{error:'settings_access_denied'});
   touch();
   if(req.url==='/api/close'){reply(204);setImmediate(close);return;}
   if(req.url==='/api/ping')return reply(200,{heartbeatMilliseconds});
   if(!/^application\/json(?:;|$)/iu.test(req.headers['content-type']||''))return reply(415,{error:'settings_json_required'});
   let size=0,chunks=[];for await(const chunk of req){size+=chunk.length;if(size>bodyLimit){reply(413,{error:'settings_request_too_large'});req.resume();return;}chunks.push(chunk);}
   let patch;try{patch=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{return reply(400,{error:'settings_invalid_json'});}
   reply(200,updateSettings(patch,file));
  }catch(error){if(res.headersSent){res.destroy();return;}const message=String(error.message);reply(/^settings_(?:conflict|busy)/u.test(message)?409:/^(?:settings_invalid|invalid_)/u.test(message)?400:500,{error:message});}
 });
 server.requestTimeout=10000;server.headersTimeout=10000;server.keepAliveTimeout=1000;server.maxHeadersCount=30;
 function close(){if(!closing){clearTimeout(timer);closing=new Promise((resolve,reject)=>{server.close(error=>error?reject(error):resolve());server.closeIdleConnections();});}return closing;}
 function touch(){clearTimeout(timer);timer=setTimeout(()=>{close().catch(()=>{});},idleMilliseconds);timer.unref();}
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
 origin='http://127.0.0.1:'+server.address().port;touch();return {origin,url:origin+'/#'+token,token,close};
}
function edgePath(){
 for(const base of [process.env['ProgramFiles(x86)'],process.env.ProgramFiles,process.env.LOCALAPPDATA]){if(!base)continue;const file=path.join(base,'Microsoft/Edge/Application/msedge.exe');if(fs.existsSync(file)&&fs.statSync(file).isFile())return file;}
 throw new Error('settings_edge_not_found: 请先安装 Microsoft Edge，或使用 Codex 原生插件设置。');
}
// Fits the settings form at its existing font sizes. Longer tabs keep their normal scrolling.
function settingsWindowSize(workArea){return {width:Math.min(760,workArea.width),height:Math.min(720,workArea.height)};}
async function launchWindow(url){
 const {execute}=require('./desktop.cjs');
 const area=await execute('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',path.join(__dirname,'../windows/settings-work-area.ps1')],'');
 const size=settingsWindowSize(area);
 const child=spawn(edgePath(),['--app='+url,'--window-size='+size.width+','+size.height,'--no-first-run'],{detached:true,windowsHide:false,stdio:'ignore'});
 await new Promise((resolve,reject)=>{child.once('spawn',resolve);child.once('error',reject);});child.unref();
}
async function openSettingsWindow({launch=launchWindow,...options}={}){const server=await createSettingsServer(options);try{await launch(server.url);return server;}catch(error){await server.close();throw error;}}
function launchSettingsPopup({spawnProcess=spawn,executable=process.execPath,script=path.resolve(__dirname,'../bin/settings.cjs'),env=process.env}={}){
 return new Promise((resolve,reject)=>{
  let child,settled=false;
  try{child=spawnProcess(executable,[script],{cwd:path.resolve(__dirname,'..'),detached:true,env,windowsHide:true,stdio:'ignore'});}catch(error){reject(error);return;}
  child.once('error',error=>{if(!settled){settled=true;reject(error);}});
  child.once('spawn',()=>{if(settled)return;settled=true;child.unref();resolve();});
 });
}
module.exports={createSettingsServer,openSettingsWindow,launchSettingsPopup,edgePath,settingsWindowSize};
