type SettingValue=string|number|boolean;
type SettingField={type:'string'|'number'|'integer'|'boolean';title:string;description?:string;enum?:SettingValue[];minimum?:number;maximum?:number};
type SettingsPacket={schema:{properties:Record<string,SettingField>};values:Record<string,SettingValue>;version:string;layout:{sections:{title:string;fields:string[]}[]}};
type Control=HTMLInputElement|HTMLTextAreaElement|HTMLSelectElement;
const form=document.querySelector<HTMLFormElement>('#settings')!;
const message=document.querySelector<HTMLDivElement>('#message')!,changes=document.querySelector<HTMLSpanElement>('#changes')!;
const save=document.querySelector<HTMLButtonElement>('#save')!,reload=document.querySelector<HTMLButtonElement>('#reload')!,closeButton=document.querySelector<HTMLButtonElement>('#close')!;
const nav=document.querySelector<HTMLElement>('#sections')!,controls=new Map<string,Control>();
const token=location.hash.slice(1)||sessionStorage.getItem('compact-settings-session')||'';
if(token)sessionStorage.setItem('compact-settings-session',token);
history.replaceState(null,'',location.pathname);
let packet:SettingsPacket|undefined,busy=false,connected=true,closing=false,activePage='mechanism';
type Catalog={words:Record<string,string>;labels:Record<string,{title:string;description:string}>};
type Languages={system:string;catalogs:Record<string,Catalog>;errorCodes:Record<string,(string|number)[]>};
const language=document.querySelector<HTMLSelectElement>('#language')!;
let translations:Languages;
let words:Record<string,string>={missingToken:message.dataset.missing!};
let currentNotice='loading',noticeError=false,details='';
type FailurePacket={available:boolean;fieldKeys?:Record<string,string>;entries:Array<{timestamp:number|null;timestampText:string;fields:Record<string,string>}>};
function notice(key:string,error=false,detail=''){
 currentNotice=key;noticeError=error;details=detail;
 message.textContent=(words[key]||'Could not load settings.')+(detail?' '+detail:'');
 message.className=error?'message error':'message';
 message.setAttribute('role',error?'alert':'status');
}
async function request(endpoint:string,body?:unknown):Promise<any>{
 const response=await fetch('/api/'+endpoint,{method:body===undefined?'GET':'POST',headers:{'x-compact-settings-token':token,...(body===undefined?{}:{'content-type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})});
 if(response.status===204)return;const result=await response.json();if(!response.ok)throw new Error(result.error||'settings_connection_failed');return result;
}
function patch(){
 const set:Record<string,SettingValue>={};if(!packet)return set;
 for(const [id,control] of controls){
  const field=packet.schema.properties[id];
  let value:SettingValue=control.value;
  if(field.type==='boolean')value=(control as HTMLInputElement).checked;
  else if(field.type==='number'||field.type==='integer')value=Number(control.value);
  if(value===packet.values[id])continue;
  // The legacy compact-only action is stored as a boolean, not an action enum.
  if(id==='contextAction'&&value==='compact_only')set.resumeGoalAfterCompact=false;
  else set[id]=value;
 }
 return set;
}
function refresh(){
 const count=Object.keys(patch()).length;
 changes.textContent=packet?(count?words.dirty.replace('{count}',String(count)):words.clean):words.empty||'';
 save.disabled=busy||!connected||count===0;
 language.disabled=busy||!packet;
 reload.disabled=busy||!token;
 if(!words.save)return;
 save.textContent=busy?words.processing:words.save;
}
function revealLabel(button:HTMLButtonElement,shown:boolean){
 button.textContent=shown?words.hide:words.show;
 button.setAttribute('aria-label',shown?words.hideAnswer:words.showAnswer);
 button.setAttribute('aria-pressed',String(shown));
}
function fieldControl(id:string,field:SettingField,value:SettingValue){
 const row=document.createElement('div');row.className=field.type==='boolean'?'field toggle-field':'field';
 const description=document.createElement('div');description.className='field-description';
 const label=document.createElement('label');label.htmlFor=id;label.textContent=field.title;description.append(label);
 const help=document.createElement('div');help.id=id+'-help';description.append(help);
 let control:Control;
 if(field.enum){control=document.createElement('select');for(const value of field.enum){const option=document.createElement('option');option.value=String(value);option.textContent=String(value);control.append(option);}}
 else if(id.endsWith('Question')||id.endsWith('Json')){control=document.createElement('textarea');control.rows=id.endsWith('Question')?10:8;control.className='multiline-setting';control.spellcheck=false;}
 else{control=document.createElement('input');control.type=field.type==='boolean'?'checkbox':field.type==='number'||field.type==='integer'?'number':id==='goalTestExpectedAnswer'?'password':'text';if(control.type==='number'){control.step=field.type==='integer'?'1':'any';if(field.minimum!==undefined)control.min=String(field.minimum);if(field.maximum!==undefined)control.max=String(field.maximum);}if(control.type!=='checkbox'){control.required=true;control.autocomplete='off';}}
 control.id=id;control.name=id;control.setAttribute('aria-describedby',help.id);if(field.type==='boolean')(control as HTMLInputElement).checked=Boolean(value);else control.value=String(value);control.addEventListener('input',refresh);controls.set(id,control);
 row.append(description);
 if(id==='goalTestExpectedAnswer'){
  const wrapper=document.createElement('div');wrapper.className='answer-control';
  const reveal=document.createElement('button');reveal.type='button';
  reveal.addEventListener('click',()=>{
   const input=control as HTMLInputElement;
   input.type=input.type==='password'?'text':'password';
   revealLabel(reveal,input.type==='text');
  });
  wrapper.append(control,reveal);row.append(wrapper);
 }else row.append(control);
 return row;
}
let failures:FailurePacket|undefined,logError=false;
function showFailures(){
 const panel=document.querySelector<HTMLElement>('#failure-log')!;
 panel.replaceChildren();
 if(logError){panel.textContent=words.logFailed;return;}
 if(!failures){panel.textContent=words.logLoading;return;}
 if(!failures.available){panel.textContent=words.logUnavailable;return;}
 if(!failures.entries.length){panel.textContent=words.logEmpty;return;}
 for(const entry of failures.entries){
  const article=document.createElement('article');article.className='failure-entry';
  const title=document.createElement('h3');title.textContent=entry.timestampText;article.append(title);
  for(const [label,value] of Object.entries(entry.fields)){
   const row=document.createElement('p'),strong=document.createElement('strong');
   const key=failures.fieldKeys?.[label];
   strong.textContent=(key?words[key]:label)+words.separator;
   row.append(strong,document.createTextNode(value));article.append(row);
  }
  panel.append(article);
 }
}
async function loadFailures(panel:HTMLElement){
 try{const result=await request('failures');if(!panel.isConnected)return;failures=result;logError=false;}
 catch{if(!panel.isConnected)return;logError=true;}
 showFailures();
}
const popupPages=[
 {id:'mechanism',title:'mechanism',groups:[
  {title:'hooks',fields:['enabled','stopHookEnabled','postModelRequestHookEnabled']},
   {title:'threadScope',fields:['goalModeOnly','maxFailureAgeDays']},
   {title:'scan',fields:['scanEnabled','scanIntervalSeconds']},
   {title:'notifications',fields:['notificationDurationSeconds']}
 ]},
 {id:'events',title:'events',groups:[]},
 {id:'test',title:'test',groups:[{title:'gate',fields:['goalTestQuestion','goalTestExpectedAnswer','goalTestTimeoutSeconds']}]},
 {id:'inspection',title:'inspection',groups:[{title:'cycle',prefix:'goalInspection'}]},
 {id:'records',title:'records',groups:[]}
];
function idsForGroup(group:{fields?:string[];prefix?:string}){if(group.fields)return group.fields;return Object.keys(packet!.schema.properties).filter(id=>id.startsWith(group.prefix!));}
const eventCategories=['context','network','auth','service'];
let eventLayoutMode:'cards'|'tabs'='tabs';
let activeEventCategory='context';
const expandedCategories=new Set<string>();

function appendCodes(container:HTMLElement,id:string){
 for(const value of translations.errorCodes[id]){
  const code=document.createElement('code');
  code.textContent=String(value);
  container.append(code);
 }
}
function filterCodes(container:HTMLElement,query:string){
 let matches=0;
 container.querySelectorAll('code').forEach(code=>{
  code.hidden=!code.textContent!.toLowerCase().includes(query);
  if(!code.hidden)matches++;
 });
 return matches;
}
function setSearchLabel(search:HTMLInputElement){
 search.placeholder=words.searchCodes;
 search.setAttribute('aria-label',words.searchCodes);
}
function filterEventCodes(panel:HTMLElement,searching:boolean){
 const search=panel.querySelector<HTMLInputElement>('#event-search')!;
 const query=search.value.trim().toLowerCase();
 let count=0;
 for(const id of eventCategories){
  const card=panel.querySelector<HTMLElement>('#event-category-'+id)!;
  const reference=card.querySelector('details')!;
  const matches=filterCodes(reference,query);
  reference.hidden=matches===0;
  const total=translations.errorCodes[id].length;
  const amount=query?matches+' / '+total:String(total);
  reference.querySelector('summary')!.textContent=words.eventCodes+' ('+amount+')';
  if(searching){
   reference.open=Boolean(query&&matches);
   if(reference.open){
    if(!count)activeEventCategory=id;
    if(eventLayoutMode==='cards')expandedCategories.add(id);
   }
  }
  count+=matches;
 }
 const result=panel.querySelector<HTMLElement>('#event-results')!;
 result.textContent=count?words.codeCount.replace('{count}',String(count)):words.noCodes;
 updateEventLayout(panel);
}
function updateEventLayout(panel:HTMLElement){
 const tabbed=eventLayoutMode==='tabs';
 panel.querySelector<HTMLElement>('#event-tabs')!.hidden=!tabbed;
 for(const id of eventCategories){
  const selected=id===activeEventCategory;
  const tab=panel.querySelector<HTMLButtonElement>('#event-tab-'+id)!;
  tab.setAttribute('aria-selected',String(selected));
  tab.tabIndex=selected?0:-1;
  const card=panel.querySelector<HTMLElement>('#event-category-'+id)!;
  const title=card.querySelector<HTMLButtonElement>('.event-category-title')!;
  const body=card.querySelector<HTMLElement>('.event-category-body')!;
  card.hidden=tabbed?!selected:card.querySelector('details')!.hidden;
  card.setAttribute('role',tabbed?'tabpanel':'group');
  card.setAttribute('aria-labelledby',tabbed?tab.id:title.id);
  title.hidden=tabbed;
  title.setAttribute('aria-expanded',String(expandedCategories.has(id)));
  body.hidden=!tabbed&&!expandedCategories.has(id);
 }
}
function navigateTabs(event:KeyboardEvent){
 const tabs=Array.from((event.currentTarget as HTMLElement).querySelectorAll('button'));
 const index=tabs.indexOf(event.target as HTMLButtonElement);
 if(index<0)return;
 let next:number;
 switch(event.key){
  case 'Home':next=0;break;
  case 'End':next=tabs.length-1;break;
  case 'ArrowLeft':next=(index+tabs.length-1)%tabs.length;break;
  case 'ArrowRight':next=(index+1)%tabs.length;break;
  default:return;
 }
 event.preventDefault();
 tabs[next].click();
 tabs[next].focus();
}
function renderEventSettings(panel:HTMLElement){
 const template=document.querySelector<HTMLTemplateElement>('#event-settings-template')!;
 panel.append(template.content.cloneNode(true));
 panel.prepend(panel.querySelector('.event-layout-label')!);
 const layout=panel.querySelector<HTMLSelectElement>('#eventLayout')!;
 layout.value=eventLayoutMode;
 layout.addEventListener('change',()=>{
  eventLayoutMode=layout.value==='cards'?'cards':'tabs';
  if(eventLayoutMode==='cards')expandedCategories.add(activeEventCategory);
  updateEventLayout(panel);
 });
 const wait='waitForIdleSeconds';
 panel.querySelector('.event-general')!.append(fieldControl(wait,packet!.schema.properties[wait],packet!.values[wait]));
 const search=panel.querySelector<HTMLInputElement>('#event-search')!;
 search.addEventListener('input',()=>filterEventCodes(panel,true));
 const tabs=panel.querySelector<HTMLElement>('#event-tabs')!;
 tabs.addEventListener('keydown',navigateTabs);
 const category=document.querySelector<HTMLTemplateElement>('#event-category-template')!;
 for(const id of eventCategories){
  const card=category.content.firstElementChild!.cloneNode(true) as HTMLElement;
  card.id='event-category-'+id;
  card.dataset.eventCategory=id;
  const tab=document.createElement('button');
  tab.type='button';
  tab.id='event-tab-'+id;
  tab.dataset.word=id;
  tab.setAttribute('role','tab');
  tab.setAttribute('aria-controls',card.id);
  tab.addEventListener('click',()=>{
   activeEventCategory=id;
   if(card.querySelector('details')!.hidden){
    search.value='';
    filterEventCodes(panel,true);
   }else updateEventLayout(panel);
  });
  tabs.append(tab);
  const title=card.querySelector<HTMLButtonElement>('.event-category-title')!;
  const body=card.querySelector<HTMLElement>('.event-category-body')!;
  title.id='event-title-'+id;
  title.dataset.word=id;
  body.id='event-body-'+id;
  title.setAttribute('aria-controls',body.id);
  title.addEventListener('click',()=>{
   if(expandedCategories.has(id))expandedCategories.delete(id);
   else{
    expandedCategories.add(id);
    activeEventCategory=id;
   }
   updateEventLayout(panel);
  });
  const activate=()=>{activeEventCategory=id;};
  body.addEventListener('focusin',activate);
  body.addEventListener('input',activate);
  card.querySelector<HTMLElement>('.event-category-summary')!.dataset.word='event.'+id+'Summary';
  const preview=card.querySelector<HTMLElement>('.event-category-codes')!;
  if(id==='service')preview.dataset.word='eventServiceCodes';
  else preview.textContent=translations.errorCodes[id].slice(0,3).join(' · ');
  appendCodes(card.querySelector<HTMLElement>('.code-list')!,id);
  const fields=card.querySelector('.event-fields')!;
  for(const key of idsForGroup({prefix:id})){
   fields.append(fieldControl(key,packet!.schema.properties[key],packet!.values[key]));
  }
  panel.append(card);
 }
}
function translateEventSettings(panel:HTMLElement){
 panel.querySelectorAll<HTMLElement>('[data-word]').forEach(node=>node.textContent=words[node.dataset.word!]);
 panel.querySelector('#event-tabs')!.setAttribute('aria-label',words.eventCategories);
 setSearchLabel(panel.querySelector<HTMLInputElement>('#event-search')!);
 filterEventCodes(panel,false);
}
nav.addEventListener('keydown',navigateTabs);
function selectPage(id:string){activePage=id;for(const tab of Array.from(nav.querySelectorAll<HTMLButtonElement>('[role=tab]'))){const selected=tab.dataset.page===id;tab.setAttribute('aria-selected',String(selected));tab.tabIndex=selected?0:-1;}for(const panel of Array.from(form.querySelectorAll<HTMLElement>(':scope > [role=tabpanel]')))panel.hidden=panel.dataset.page!==id;}
function filterHookCodes(list:HTMLDetailsElement){
 const query=list.querySelector('input')!.value.trim().toLowerCase();
 let count=0;
 list.querySelectorAll<HTMLElement>('.code-list').forEach(group=>{
  const matches=filterCodes(group,query);
  group.hidden=!matches;
  (group.previousElementSibling as HTMLElement).hidden=!matches;
  count+=matches;
 });
 list.querySelector('[role=status]')!.textContent=count?'':words.noCodes;
}
function updateHelp(id:string,description:string){
 const help=document.getElementById(id+'-help')!;
 let text=help.querySelector('p');
 if(!text){text=document.createElement('p');help.append(text);}
 text.textContent=description;
 if(id!=='stopHookEnabled'&&id!=='postModelRequestHookEnabled')return;
 let list=help.querySelector('details');
 if(!list){
  list=document.createElement('details');
  list.className='hook-codes';
  const search=document.createElement('input');
  search.type='search';
  search.className='hook-code-search';
  search.addEventListener('input',()=>filterHookCodes(list!));
  const result=document.createElement('span');
  result.setAttribute('role','status');
  list.append(document.createElement('summary'),search,result);
  for(const id of eventCategories){
   const heading=document.createElement('strong');
   heading.dataset.word=id;
   const items=document.createElement('div');
   items.className='code-list';
   appendCodes(items,id);
   list.append(heading,items);
  }
  help.append(list);
 }
 list.querySelector('summary')!.textContent=words[id==='stopHookEnabled'?'stopCodes':'postCodes'];
 setSearchLabel(list.querySelector('input')!);
 list.querySelectorAll('strong').forEach(node=>node.textContent=words[node.dataset.word!]);
 filterHookCodes(list);
}
function translate(){
 const tag=language.value==='auto'?translations.system:language.value;
 const catalog=translations.catalogs[tag];
 words=catalog.words;
 document.documentElement.lang=tag;
 document.title='GTAM · '+words.heading;
 document.querySelector('h1')!.textContent=words.heading;
 document.querySelector('.language span')!.textContent=words.language;
 language.options[0].textContent=words.auto;
 document.querySelector('.page-header p')!.textContent=words.intro;
 document.querySelector('.local-note')!.textContent=words.note;
 nav.setAttribute('aria-label',words.nav);
 form.setAttribute('aria-label',words.heading);
 reload.textContent=words.reload;closeButton.textContent=words.close;
 for(const page of popupPages){
  const panel=document.getElementById('panel-'+page.id)!;
  nav.querySelector('[data-page="'+page.id+'"]')!.textContent=words[page.title];
  panel.setAttribute('aria-label',words[page.title]);
  panel.querySelector('h2')!.textContent=words[page.title];
  panel.querySelector('.page-description')!.textContent=words[page.id+'Help'];
  if(page.id==='events')translateEventSettings(panel);
  else panel.querySelectorAll('h3.group-heading').forEach((heading,index)=>heading.textContent=words[page.groups[index].title]);
 }
 for(const [id,control] of controls){
  if(control===language)continue;
  const label=catalog.labels[id];
  control.labels![0].textContent=label.title;
  updateHelp(id,label.description);
  if(control instanceof HTMLSelectElement){
   for(const option of Array.from(control.options))option.textContent=words['option.'+option.value]??option.value;
  }
 }
 const reveal=form.querySelector<HTMLButtonElement>('.answer-control button');
 if(reveal)revealLabel(reveal,controls.get('goalTestExpectedAnswer')?.type==='text');
 showFailures();notice(currentNotice,noticeError,details);refresh();
}
language.addEventListener('change',translate);
function render(next:SettingsPacket){
 packet=next;form.replaceChildren();nav.replaceChildren();controls.clear();
 language.value=String(packet.values.language);controls.set('language',language);
 for(const [index,page] of popupPages.entries()){const tab=document.createElement('button');tab.type='button';tab.setAttribute('role','tab');tab.dataset.page=page.id;tab.textContent=page.title;tab.setAttribute('aria-selected',String(index===0));tab.tabIndex=index===0?0:-1;tab.addEventListener('click',()=>selectPage(page.id));nav.append(tab);
  const panel=document.createElement('section');panel.dataset.page=page.id;panel.id='panel-'+page.id;panel.setAttribute('role','tabpanel');panel.setAttribute('aria-label',page.title);panel.hidden=index!==0;
  const heading=document.createElement('h2');heading.textContent=page.title;panel.append(heading);const intro=document.createElement('p');intro.className='page-description';panel.append(intro);
  if(page.id==='events')renderEventSettings(panel);
  else for(const group of page.groups){const card=document.createElement('div');card.className='settings-group';const groupHeading=document.createElement('h3');groupHeading.className='group-heading';card.append(groupHeading);for(const id of idsForGroup(group)){const field=next.schema.properties[id];if(field)card.append(fieldControl(id,field,next.values[id]));}panel.append(card);}
  if(page.id==='records'){const log=document.createElement('div');log.id='failure-log';log.setAttribute('aria-live','polite');panel.append(log);void loadFailures(log);}
  form.append(panel);
 }
 selectPage(popupPages.some(page=>page.id===activePage)?activePage:popupPages[0].id);translate();
}
function showError(error:unknown){
 const text=error instanceof Error?error.message:String(error);
 if(text.startsWith('settings_conflict'))return notice('conflict',true);
 if(text.startsWith('settings_busy'))return notice('busy',true);
 if(text.includes('patterns_json'))return notice('invalidPatterns',true);
 if(text.includes('regex'))return notice('invalidRegex',true);
 if(text.startsWith('settings_invalid')||text.startsWith('invalid_'))return notice('invalid',true,text);
 notice('failed',true,text);
}
async function load(){
 busy=true;refresh();
 try{
  translations??=await request('languages');
  if(!packet)words=(translations.catalogs[document.documentElement.lang]??translations.catalogs[translations.system]).words;
  notice('loading');render(await request('settings'));connected=true;notice('loaded');
 }catch(error){showError(error);}finally{busy=false;refresh();}
}
reload.addEventListener('click',()=>{if(Object.keys(patch()).length&&!confirm(words.reloadConfirm))return;void load();});
form.addEventListener('keydown',event=>{
 if(event.key==='Enter'&&event.target instanceof HTMLInputElement&&event.target.type==='search')event.preventDefault();
});
form.addEventListener('invalid',event=>{
 const control=event.target as Control;
 if(control!==form.querySelector(':invalid')){event.preventDefault();return;}
 const panel=control.closest<HTMLElement>('section[data-page]')!;
 selectPage(panel.dataset.page!);
 const category=control.closest<HTMLElement>('[data-event-category]');
 if(category){
  activeEventCategory=category.dataset.eventCategory!;
  expandedCategories.add(activeEventCategory);
  const search=panel.querySelector<HTMLInputElement>('#event-search')!;
  search.value='';
  filterEventCodes(panel,true);
 }
},true);
form.addEventListener('submit',async event=>{event.preventDefault();if(!packet||busy||!connected)return;const set=patch();if(!Object.keys(set).length)return;busy=true;refresh();notice('saving');try{render(await request('settings',{expectedVersion:packet.version,set}));notice('saved');}catch(error){showError(error);}finally{busy=false;refresh();}});
async function closeWindow(){if(Object.keys(patch()).length&&!confirm(words.closeConfirm))return;closing=true;await fetch('/api/close',{method:'POST',headers:{'x-compact-settings-token':token},keepalive:true}).catch(()=>{});sessionStorage.removeItem('compact-settings-session');window.close();}
closeButton.addEventListener('click',()=>{void closeWindow();});
window.addEventListener('beforeunload',event=>{if(!closing&&Object.keys(patch()).length){event.preventDefault();event.returnValue='';}});
if(token)setInterval(()=>{if(!closing)void request('ping',{}).catch(()=>{connected=false;refresh();notice('disconnected',true);});},30000);
if(token)void load();else{connected=false;notice('missingToken',true);refresh();}
