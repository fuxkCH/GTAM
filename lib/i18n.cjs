const english=require('../locales/en-US.json');
const languages=['auto','zh-CN','zh-TW','en-US'];
const catalogs=new Map([['en-US',english]]);

function resolveLanguage(language,system=Intl.DateTimeFormat().resolvedOptions().locale){
 if(language&&language!=='auto')return languages.includes(language)?language:'en-US';
 try{
  const locale=new Intl.Locale(system).maximize();
  if(locale.language==='zh')return locale.script==='Hant'?'zh-TW':'zh-CN';
 }catch{}
 return 'en-US';
}
function messages(language){
 const tag=resolveLanguage(language);
 if(!catalogs.has(tag)){
  try{catalogs.set(tag,{...english,...require('../locales/'+tag+'.json')});}
  catch(error){if(error.code!=='MODULE_NOT_FOUND'&&!(error instanceof SyntaxError))throw error;catalogs.set(tag,english);}
 }
 return catalogs.get(tag);
}
module.exports={languages,resolveLanguage,messages};
