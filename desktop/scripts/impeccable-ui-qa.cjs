// Browser-only fixture QA. No Sidecar, downloads, external navigation or account data.
// Install Playwright separately, then set DOWNANY_QA_PLAYWRIGHT to its module path.
const {chromium}=require(process.env.DOWNANY_QA_PLAYWRIGHT || 'playwright');
const path=require('node:path');
const assert=require('node:assert/strict');
const root=path.resolve(__dirname,'../..');
const evidence=process.env.DOWNANY_QA_EVIDENCE || path.join(root,'../downany-impeccable-evidence');
fsMkdir();
function fsMkdir(){require('node:fs').mkdirSync(evidence,{recursive:true});}
const fs=require('node:fs');
const {createFixtureSnapshot,createFixtureSearchResults}=require('./electron-layout/fixture.cjs');
const phase=process.argv[2]||'before';
(async()=>{
 const browser=await chromium.launch({executablePath:process.env.DOWNANY_QA_CHROMIUM || '/usr/bin/chromium',headless:true});
 const context=await browser.newContext({viewport:{width:1100,height:800}});
 context.setDefaultTimeout(7000);
 const snapshot=createFixtureSnapshot('/tmp/downany-ui-fixture');
 snapshot.settings.theme_mode='light';
 snapshot.tasks.push({...snapshot.tasks[0],id:'failure',status:'failed',title:'很长的失败任务标题用于检查中英文排版 Long video title with multiple languages',error_message:'Network timeout',error_code:'network_error'});
 snapshot.tasks[0].group_id='collection';snapshot.tasks[0].group_title='合集 · 创作参考';snapshot.tasks[0].group_index=1;
 const errors=[];const results=[];const checks=[];
 const page=await context.newPage();
 await page.route('**/qa-media.mp4',route=>route.fulfill({path:process.env.DOWNANY_QA_MEDIA || '/tmp/downany-qa/qa-media.mp4',contentType:'video/mp4'}));
 page.on('pageerror',e=>errors.push(String(e)));
 await page.addInitScript(({snapshot,search})=>{
  const listeners={};const subscribe=(key,fn)=>{(listeners[key]??=[]).push(fn);return()=>listeners[key]=listeners[key].filter(v=>v!==fn)};
  const emit=event=>(listeners.onEvent||[]).forEach(fn=>fn(event));window.__qa={snapshot,emit,calls:[],emitState:state=>(listeners.onState||[]).forEach(fn=>fn(state)),state:'connected',delay:250,emptyResults:false};
  const noop=async()=>undefined;
  window.api={platform:'darwin',request:async(method,payload={})=>{
   window.__qa.calls.push(method);
   if(method==='app.getSnapshot')return window.__qa.snapshot;if(method==='settings.get'){await new Promise(r=>setTimeout(r,location.hash==='#loading'?2000:0));return snapshot.settings;}
   if(method==='history.list')return {items:snapshot.tasks.filter(t=>t.status==='completed'),total:5};
   if(method==='settings.update'){if(window.__qa.failSave)throw Error('fixture failure');return {...snapshot.settings,...payload};}
   if(method==='download.createTasks')return {taskIds:['qa-created']};
   if(method==='download.parseUrls'){setTimeout(()=>payload.urls.forEach((url,index)=>emit({event:'download.parseResult',payload:{parseId:'qa-parse',index,url,ok:!url.includes('fail'),error:'Timeout',info:{title:'示例视频 · A long video title',platform:'web',formats:[],thumbnail_url:''}}})),window.__qa.delay);return {parseId:'qa-parse'};}
   if(method==='search.query'){setTimeout(()=>emit({event:'search.result',payload:{searchId:payload.searchId,query:payload.query,platform:payload.platform,ok:!payload.query.includes('fail'),error:'timeout',items:window.__qa.emptyResults?[]:search}}),window.__qa.delay);return {searchId:payload.searchId};}
   return {};
  },getConnectionState:async()=> location.hash==='#offline'?'failed':window.__qa.state,getLogDir:async()=>'/tmp/downany-ui-fixture/logs',getNativeTheme:async()=> 'light',setThemeSource:async(theme)=>{document.documentElement.dataset.theme=theme},openPath:async()=>'',showItemInFolder:noop,selectDirectory:async()=>null,openSettings:noop,readClipboardText:async()=>'',quit:noop,checkAppUpdate:async()=>({status:'current',currentVersion:'fixture'}),openExternal:async()=>{window.__qa.calls.push('openExternal')},openExtractWindow:noop,showTaskContextMenu:async()=>null,
  media:{inspect:async()=>({duration:2,files:[{id:'original',name:'示例媒体.mp4',kind:'video',url:'/qa-media.mp4',path:'/tmp/downany-ui-fixture/示例媒体.mp4',bytes:10000,duration:2,video:'H.264',audio:'AAC'}],video:'H.264',audio:'AAC'}),subscribe:()=>()=>{},onEvent:()=>()=>{},jobs:async()=>[],listJobs:async()=>[],open:noop,cancel:noop},
  telegram:{getConfig:async()=>({bound:false,autoSend:false,targets:[]}),listDeliveries:async()=>({items:[],total:0,offset:0,limit:10}),bind:noop,discoverTargets:async()=>[],selectTarget:noop,sendTest:noop,setAutoSend:noop,disconnect:noop,retry:noop}};
  for(const key of ['onEvent','onState','onNavigate','onNativeTheme','onMigration','onSettingsFocus','onExternalEnqueue','onHighlightTask'])window.api[key]=fn=>subscribe(key,fn);
 },{snapshot,search:createFixtureSearchResults()});
 async function shot(name){await page.waitForTimeout(120);await page.screenshot({path:`${evidence}/${phase}-${name}.png`});const geometry=await page.evaluate(()=>({width:innerWidth,overflow:document.documentElement.scrollWidth>innerWidth,clipped:[...document.querySelectorAll('main,.settings-content,.nd-body')].filter(e=>e.scrollWidth>e.clientWidth+2).map(e=>e.className)}));results.push({name,...geometry});assert(!geometry.overflow && !geometry.clipped.length,`Layout overflow: ${name}`);}
 await page.goto('http://127.0.0.1:4173/');await page.waitForSelector('.workbench');await shot('tasks');
 for(const name of ['队列','合集','历史','搜索']){await page.getByRole('navigation',{name:'主要视图'}).getByRole('button',{name,exact:true}).click();await shot(name);}
 await page.getByRole('button',{name:'新建下载',exact:true}).click();await shot('add');await page.keyboard.press('Escape');
 await page.setViewportSize({width:760,height:640});await shot('narrow-search');
 await page.goto('http://127.0.0.1:4173/settings.html');await page.waitForSelector('.settings-page-header');await shot('settings-download');
 const settings=page.locator('.settings-tabs button');for(let i=1;i<await settings.count();i++){await settings.nth(i).click();await shot('settings-'+i);}

 if(phase==='after'){
  await page.goto('http://127.0.0.1:4173/');await page.waitForSelector('.workbench');
  await page.getByRole('navigation',{name:'主要视图'}).getByRole('button',{name:'合集',exact:true}).click();await page.locator('.playlist-group-toggle').click();await shot('collection-expanded');

  await page.setViewportSize({width:760,height:600});await page.goto('http://127.0.0.1:4173/');await page.waitForSelector('.workbench');await shot('narrow-tasks');
  await page.getByRole('button',{name:'选择任务 亮图媒体焦点验收',exact:true}).click();await page.waitForSelector('.action-row');await shot('completed');
  await page.getByRole('button',{name:'编辑副本',exact:true}).click();await shot('editor');await page.locator('.edit-footer').scrollIntoViewIfNeeded();await shot('editor-controls');await page.getByRole('button',{name:'返回任务',exact:true}).first().click();checks.push('Media editor opens and returns without export');
  await page.getByRole('button',{name:'新建下载',exact:true}).click();
  for(let i=0;i<12;i++)await page.keyboard.press('Tab');
  assert(await page.locator('dialog[open]').evaluate(e=>e.contains(document.activeElement)));
  await page.getByLabel('视频或网页链接',{exact:true}).fill('not a url');await page.getByRole('button',{name:'解析链接',exact:true}).click();await shot('add-validation');
  assert(await page.getByLabel('视频或网页链接',{exact:true}).getAttribute('aria-invalid')==='true');
  await page.getByLabel('视频或网页链接',{exact:true}).fill('https://example.com/unique');
  await page.evaluate(()=>window.__qa.delay=1500);
  await page.getByRole('button',{name:'解析链接',exact:true}).click();await shot('add-loading');
  await page.getByRole('button',{name:'取消解析',exact:true}).click();await shot('add-cancelled');
  await page.keyboard.press('Escape');await page.waitForTimeout(100);assert(await page.getByRole('button',{name:'新建下载',exact:true}).evaluate(e=>e===document.activeElement));
  await page.emulateMedia({reducedMotion:'reduce'});await page.getByRole('button',{name:'新建下载',exact:true}).click();assert.equal(await page.locator('dialog[open]').evaluate(e=>getComputedStyle(e).animationName),'none');assert(await page.getByLabel('视频或网页链接',{exact:true}).inputValue()==='https://example.com/unique');
  await page.getByLabel('视频或网页链接',{exact:true}).fill('https://example.com/unique\nhttps://example.com/fail');await page.evaluate(()=>window.__qa.delay=300);
  await page.getByRole('button',{name:'解析链接',exact:true}).click();await page.waitForTimeout(500);await shot('add-partial-error');
  const beforeCreate=await page.evaluate(()=>window.__qa.calls.filter(m=>m==='download.createTasks').length);
  await page.getByRole('button',{name:'开始下载',exact:true}).evaluate(e=>{e.click();e.click()});await page.waitForTimeout(200);await shot('add-success');
  assert.equal(await page.evaluate(()=>window.__qa.calls.filter(m=>m==='download.createTasks').length),beforeCreate+1);
  await page.keyboard.press('Escape');checks.push('Add validation, loading, cancellation, focus restoration, draft retention, partial error and duplicate submit guard');
  const nav=page.getByRole('navigation',{name:'主要视图'});
  await nav.getByRole('button',{name:'历史',exact:true}).click();await page.getByLabel('历史维护',{exact:true}).click();await page.getByRole('button',{name:'清空全部下载历史…',exact:true}).click();await shot('history-confirm');await page.keyboard.press('Escape');assert(await page.getByRole('button',{name:'清空全部下载历史…',exact:true}).evaluate(e=>e===document.activeElement));assert(!(await page.evaluate(()=>window.__qa.calls)).includes('history.clear'));checks.push('History confirmation Escape restores focus and never calls clear');
  await nav.getByRole('button',{name:'搜索',exact:true}).click();
  await page.getByLabel('搜索网络视频',{exact:true}).fill('fixture');await page.evaluate(()=>window.__qa.delay=1500);await page.getByRole('search').getByRole('button',{name:'搜索',exact:true}).click();await shot('search-loading');await page.getByRole('button',{name:'取消搜索',exact:true}).click();await shot('search-cancelled');
  await page.evaluate(()=>window.__qa.delay=250);await page.getByRole('search').getByRole('button',{name:'搜索',exact:true}).click();await page.waitForSelector('.wb-video-result');await shot('search-results');
  await page.getByLabel('搜索网络视频',{exact:true}).fill('fail');await page.getByRole('search').getByRole('button',{name:'搜索',exact:true}).click();await page.waitForSelector('.wb-search-message');await shot('search-failure');
  await page.getByLabel('搜索网络视频',{exact:true}).fill('empty');await page.evaluate(()=>window.__qa.emptyResults=true);await page.getByRole('search').getByRole('button',{name:'搜索',exact:true}).click();await page.waitForTimeout(400);await shot('search-no-results');
  await page.getByLabel('搜索平台',{exact:true}).selectOption('douyin');await shot('web-search');await page.getByLabel('搜索网络视频',{exact:true}).fill('fixture');await page.getByRole('search').getByRole('button').evaluate(e=>{e.click();e.click()});await shot('web-search-opened');
  assert.equal(await page.evaluate(()=>window.__qa.calls.filter(m=>m==='openExternal').length),1);checks.push('Search loading, cancellation, results, failure, empty and external web handoff (mock)');
  await page.setViewportSize({width:600,height:600});await shot('zoom-equivalent-search');await nav.getByRole('button',{name:'队列',exact:true}).click();await shot('zoom-equivalent-queue');
  await page.setViewportSize({width:1400,height:900});await page.evaluate(()=>document.documentElement.dataset.theme='dark');await shot('dark-queue');
  await page.evaluate(()=>{window.__qa.snapshot.tasks=[];window.__qa.emit({event:'sidecar.health',payload:{}})});await nav.getByRole('button',{name:'任务',exact:true}).click();await page.waitForTimeout(100);await shot('empty-library');
  await page.evaluate(()=>{window.__qa.state='failed';window.__qa.emit({event:'sidecar.health',payload:{}})});
  await page.goto('http://127.0.0.1:4173/settings.html');await page.waitForSelector('.settings-page-header');
  await page.getByLabel('并发下载',{exact:true}).fill('4');await page.waitForTimeout(800);await shot('settings-saved');
  await page.evaluate(()=>window.__qa.failSave=true);await page.getByLabel('并发下载',{exact:true}).fill('5');await page.waitForTimeout(800);await shot('settings-save-error');
  checks.push('Settings autosave success and failure with draft retained (mock)');
  await page.setViewportSize({width:600,height:600});await shot('zoom-equivalent-settings');
  await page.evaluate(()=>document.documentElement.dataset.theme='dark');await shot('dark-settings');
  await page.goto('http://127.0.0.1:4173/settings.html#loading');await page.reload();await page.waitForSelector('.settings-loading');await shot('settings-loading');
  await page.goto('http://127.0.0.1:4173/#offline');await page.waitForSelector('.gate');await shot('connection-failed');
  checks.push('Empty library, dark themes, 600px zoom equivalent and 760px minimum window');
 }

 // The embedded page itself is Electron-only; this checks capture chrome/list UI.
 const extract=await context.newPage();extract.on('pageerror',e=>errors.push(String(e)));
 await extract.addInitScript(()=>{
  window.extractApi={onList:fn=>setTimeout(()=>fn({pageId:1,items:[{id:'one',title:'网页媒体候选 · 很长的标题 Long title to verify desktop wrapping',url:'https://example.com/media/video.mp4',kind:'video',contentType:'video/mp4',width:1920,height:1080,duration:180,bytes:5000000}],history:[]}),0),onNavigate:()=>{},onRecovery:()=>{},getInitialUrl:()=>'',isRecovery:()=>false,locate:async()=>true,enqueue:async()=>({added:[]})};
 });
 const {execFileSync}=require('node:child_process');
 for(const variant of ['before','after']){
  const html=variant==='before'?execFileSync('git',['show','20fa5b916369bf58f9d048a47c45a7c44406548d:desktop/electron/extract.html'],{cwd:root,encoding:'utf8'}):fs.readFileSync(path.join(root,'desktop/electron/extract.html'),'utf8');
  await extract.route('**/extract.html',route=>route.fulfill({body:html,contentType:'text/html'}));
  await extract.route('**/extractView.js',route=>route.fulfill({path:path.join(root,'desktop/electron/extractView.js'),contentType:'text/javascript'}));
  await extract.setViewportSize({width:760,height:640});await extract.goto('http://127.0.0.1:4173/extract.html');await extract.waitForSelector('.media-card');
  await extract.screenshot({path:`${evidence}/${variant}-extract.png`});
  await extract.unroute('**/extract.html');await extract.unroute('**/extractView.js');
 }
 checks.push('Capture window list rendered at 760px; embedded Electron webview untested');
 assert(!errors.length,errors.join('\n'));
 fs.writeFileSync(`${evidence}/${phase}-results.json`,JSON.stringify({results,checks,errors},null,2));await browser.close();

})().catch(e=>{console.error(e);process.exit(1)});
