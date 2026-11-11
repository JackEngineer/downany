/** Current workbench geometry contract. Uses only synthetic state and blocks network. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow, ipcMain, session } = require('electron');
const { createFixtureSnapshot } = require('./electron-layout/fixture.cjs');
const { waitFor } = require('./electron-layout/verification-utils.cjs');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'downany-current-layout-'));
app.setPath('userData', path.join(temp, 'profile'));
const snapshot = createFixtureSnapshot(temp);
snapshot.settings.theme_mode = 'light';
snapshot.tasks[0] = {...snapshot.tasks[0], status:'downloading', progress:47, downloaded_bytes:47_000_000, total_bytes:100_000_000, thumbnail_url:''};
snapshot.tasks.push({...snapshot.tasks[0], id:'current-failed', title:'Failed fixture', status:'failed', error_code:'network_error', progress:0});
let win;
(async () => {
  await app.whenReady();
  session.defaultSession.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']}, (_, done) => done({cancel:true}));
  ipcMain.handle('layout-fixture:request', (_, method) => {
    if (method === 'app.getSnapshot') return snapshot;
    if (method === 'settings.get') return snapshot.settings;
    if (method === 'history.list') return {items:[],total:0};
    return {};
  });
  for (const [channel, value] of Object.entries({getConnectionState:'connected',getNativeTheme:'light',getLogDir:temp,noop:null}))
    ipcMain.handle(`layout-fixture:${channel}`, () => value);
  win = new BrowserWindow({width:1120,height:760,useContentSize:true,show:false,webPreferences:{preload:path.join(__dirname,'electron-layout/production-preload.cjs'),contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
  const failures = [];
  win.webContents.on('console-message', (_, level, text) => { if(level >= 3) failures.push(text); });
  const evaluate = code => win.webContents.executeJavaScript(code, true);
  const settle = () => evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
  const click = label => evaluate(`(()=>{const b=[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(label)}||b.getAttribute('aria-label')===${JSON.stringify(label)});if(!b)throw Error('Missing control');b.click()})()`);
  const geometry = async () => {
    await settle();
    const v = await evaluate(`(()=>{const r=e=>{const x=e.getBoundingClientRect();return {left:x.left,right:x.right,top:x.top,bottom:x.bottom,width:x.width,height:x.height}};return {width:innerWidth,height:innerHeight,scroll:document.documentElement.scrollWidth,nav:r(document.querySelector('.current-sidebar')),panels:[...document.querySelectorAll('.current-task-table,.current-inspector')].map(r),primary:r(document.querySelector('.wb-new-download'))}})()`);
    assert(v.scroll <= v.width, JSON.stringify(v));
    for(const r of [v.nav,...v.panels,v.primary]) assert(r.left >= 0 && r.right <= v.width+1 && r.width > 0 && r.height > 0, JSON.stringify(v));
    assert(v.primary.top >= 0 && v.primary.bottom <= v.height, JSON.stringify(v));
    return v;
  };
  await win.loadFile(path.join(__dirname,'../dist/index.html'));
  await win.webContents.insertCSS('*,*::before,*::after { transition: none !important; animation: none !important; }');
  await waitFor(win,'document.querySelectorAll(".task-row").length===7','Current task rows');
  await click(`选择任务 ${snapshot.tasks[0].title}`);
  await settle();
  assert.equal(await evaluate('document.querySelector("[role=progressbar]").getAttribute("aria-valuenow")'),'47');
  assert.equal(await evaluate('document.querySelector(".current-progress-heading").textContent'),'47%');
  assert.equal(await evaluate('getComputedStyle(document.querySelector(".heading-line h1")).fontWeight'),'600');
  assert.equal(await evaluate('document.querySelector(".wb-filter-strip button").getBoundingClientRect().height'),36);
  for (const theme of ['light','dark']) {
    await evaluate(`document.documentElement.dataset.theme=${JSON.stringify(theme)}`);await settle();
    const selected = await evaluate(`[...document.querySelectorAll('.task-row.selected .current-task-state,.task-row.selected .current-task-size')].map(e=>{const s=getComputedStyle(e),r=e.getBoundingClientRect();return {text:e.textContent,display:s.display,visibility:s.visibility,opacity:s.opacity,width:r.width,height:r.height}})`);
    assert.equal(selected[0].text,'下载中 47%');assert.equal(selected[1].text,'95.4 MB');
    for(const item of selected){assert.notEqual(item.display,'none');assert.equal(item.visibility,'visible');assert.equal(item.opacity,'1');assert(item.width>0&&item.height>0);}

    const contrasts = await evaluate(`(()=>{const lum=c=>c.match(/[\\d.]+/g).slice(0,3).map(Number).map(v=>{v/=255;return v<=.04045?v/12.92:((v+.055)/1.055)**2.4}).reduce((s,v,i)=>s+v*[.2126,.7152,.0722][i],0);return [...document.querySelectorAll('.primary')].map(e=>{const s=getComputedStyle(e),a=lum(s.color),b=lum(s.backgroundColor);return {text:e.textContent,ratio:(Math.max(a,b)+.05)/(Math.min(a,b)+.05)}})})()`);
    for (const c of contrasts) assert(c.ratio>=4.5,JSON.stringify({theme,...c}));
    console.log(theme+' primary contrasts: '+JSON.stringify(contrasts));
  }

  assert.equal(await evaluate('Boolean(document.querySelector(".video-shell"))'),false);
  for(const [w,h] of [[1120,760],[760,560],[760,400]]) {win.setContentSize(w,h);await geometry();}
  win.setContentSize(1120,760);
  await click('选择任务 Failed fixture');await settle();
  assert.equal(await evaluate('document.querySelectorAll(".current-inspector .notice.error").length'),1);
  assert.equal(await evaluate('Boolean(document.querySelector(".video-shell"))'),false);
  for(const route of ['队列','合集','历史','搜索']) {await click(route);await geometry();}
  await win.loadFile(path.join(__dirname,'../dist/settings.html'));
  await waitFor(win,'Boolean(document.querySelector(".settings-tabs button.active"))','settings tabs');
  for(const theme of ['light','dark']) {
    await evaluate(`document.documentElement.dataset.theme=${JSON.stringify(theme)}`);await settle();
    const colors=await evaluate(`(()=>{const s=getComputedStyle(document.querySelector('.settings-tabs button.active'));return [s.color,s.backgroundColor]})()`);
    const luminance = color => color.match(/[\d.]+/g).slice(0,3).map(Number).map(v=>{v/=255;return v<=.04045?v/12.92:((v+.055)/1.055)**2.4}).reduce((sum,v,i)=>sum+v*[.2126,.7152,.0722][i],0);
    const [a,b]=colors.map(luminance);const ratio=(Math.max(a,b)+.05)/(Math.min(a,b)+.05);
    assert(ratio >= 4.5,`${theme} selected settings contrast: ${ratio}`);
    console.log(`${theme} selected settings contrast: ${ratio.toFixed(2)}:1`);
  }
  assert.deepEqual(failures,[]);
  console.log('Current native layout: PASS (7 tasks, 3 sizes, 4 secondary routes, failure state, both settings themes)');
  win.destroy();app.quit();
})().catch(error=>{console.error(error);win?.destroy();app.exit(1)});
