// Development-only verification. No test JavaScript is shipped in the editor.
// SHEET_TEST_ORIGIN must point to a disposable Sheet API/data directory.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
const ui=path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const origin=process.env.SHEET_TEST_ORIGIN;
if(!origin) throw Error('Set SHEET_TEST_ORIGIN to a disposable Sheet service');
const errors=[], failed=[], runtime=[];
const TEST_NAME=`WASM verification ${Date.now()}`;
const browser=await chromium.launch({headless:true,executablePath:process.env.SHEET_CHROMIUM||path.resolve(ui,'../../.browsers/chromium_headless_shell-1243/chrome-headless-shell-mac-arm64/chrome-headless-shell')});
const page=await browser.newPage({viewport:{width:1600,height:1000},permissions:['clipboard-read','clipboard-write']});
page.on('pageerror',e=>errors.push(e.message));
page.on('requestfailed',r=>{if(!r.url().includes('/api/events'))failed.push(r.url()+': '+r.failure()?.errorText);});
page.on('request',r=>{if(r.resourceType()==='script')runtime.push(r.url());});
await page.route(`${origin}/**`,async route=>{
  const url=new URL(route.request().url());
  if(url.pathname.startsWith('/api/')||url.pathname.startsWith('/file-assets/'))return route.continue();
  const rel=url.pathname==='/'?'index.html':decodeURIComponent(url.pathname.slice(1));
  if(!/^(index\.html|[^/]+\.css|favicon\.svg|pkg\/[A-Za-z0-9_.-]+)$/.test(rel))return route.fulfill({status:404,body:'not found'});
  try {await route.fulfill({path:path.join(ui,rel),contentType:rel.endsWith('.wasm')?'application/wasm':rel.endsWith('.js')?'text/javascript':rel.endsWith('.css')?'text/css':rel.endsWith('.svg')?'image/svg+xml':'text/html'});}catch{await route.fulfill({status:404,body:'not built'});}
});
let token;
async function snapshot(){return (await fetch(origin+'/api/bootstrap')).json();}
async function op(op,args={}){const s=await snapshot();token=s.token;const r=await fetch(origin+'/api/ui',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({op,args:{fileId:s.file?.id,...args}})});const b=await r.json();assert(r.ok,JSON.stringify(b));return b;}
async function until(fn,label){for(let i=0;i<80;i++){if(await fn())return;await page.waitForTimeout(100);}throw Error('Timed out: '+label);}
const result={checks:[],screenshots:[]};
async function check(name,fn){await fn();result.checks.push(name);console.log('PASS '+name);}
try{
 await op('create_file',{name:TEST_NAME});
 await page.goto(origin,{waitUntil:'domcontentloaded'});
 await page.waitForSelector('#rail [data-tool=frame]');
 await until(async()=>await page.locator('#file-name').textContent()===TEST_NAME,'bootstrap file');
 await check('WASM shell and fixed dark appearance',async()=>{
  assert.equal(await page.locator('html').getAttribute('data-theme'),'dark');
  assert.equal(await page.locator('#rail button').count(),8);
  assert(runtime.length&&runtime.every(u=>u.includes('/pkg/')),JSON.stringify(runtime));
 });
 await check('Create artboard through visible dialog',async()=>{
  await page.locator('#empty-artboard').click();
  await page.locator('#ab-preset').selectOption('Mobile:390x844');
  await page.locator('#ab-name').fill('Test board');
  await page.locator('[data-action=create-artboard]').click();
  await page.waitForSelector('#world [data-id]');
  await until(async()=>(await snapshot()).file.pages[0].children.some(n=>n.name==='Test board'),'artboard persisted');
 });
 await check('HTML import becomes real editable DOM',async()=>{
  await page.keyboard.press('Control+k');await page.locator('#command-input').fill('Insert HTML');await page.keyboard.press('Enter');
  await page.locator('#html-in').fill('<div layer-name="Test frame" style="position:absolute;left:20px;top:40px;width:250px;height:180px;background:#224466;display:flex;flex-direction:column;padding:12px"><div layer-name="Heading" style="font-size:24px;color:#fff">Hello WASM</div><div layer-name="Box" style="width:70px;height:40px;background:#ff8800"></div></div>');
  await page.locator('[data-action=insert-html]').click();
  await page.waitForSelector('#world [data-id] [data-id]');
  assert.match(await page.locator('#world').textContent(),/Hello WASM/);
 });
 await check('Inspector CSS mutation persists and undo/redo works',async()=>{
  await page.locator('#inspector [data-inspector-action=field][data-inspector-key=width]').fill('220');
  await page.locator('#inspector [data-inspector-action=field][data-inspector-key=width]').press('Tab');
  await until(async()=>JSON.stringify((await snapshot()).file).includes('220px'),'width save');
  await page.locator('#canvas').focus();await page.keyboard.press('Control+z');
  await until(async()=>!JSON.stringify((await snapshot()).file).includes('"width":"220px"'),'undo');
  await page.keyboard.press('Control+Shift+z');
  await until(async()=>JSON.stringify((await snapshot()).file).includes('"width":"220px"'),'redo');
 });
 await check('Actual DOM canvas drag persists world position',async()=>{
  const s=await snapshot(),board=s.file.pages[0].children[0],frame=board.children[0];
  const before=parseFloat(frame.styles.left),loc=page.locator(`#world [data-id="${frame.id}"]`),box=await loc.boundingBox();
  assert(box&&box.width>0);
  await page.mouse.move(box.x+box.width-10,box.y+box.height-10);await page.mouse.down();await page.mouse.move(box.x+box.width+35,box.y+box.height+15,{steps:8});await page.mouse.up();
  await until(async()=>parseFloat((await snapshot()).file.pages[0].children[0].children[0].styles.left)!==before,'drag save');
 });
 await check('Canvas resize handle persists dimensions',async()=>{
  const before=(await snapshot()).file.pages[0].children[0].children[0].styles.width;
  const handle=page.locator('#selection [data-handle=se]').first();const box=await handle.boundingBox();assert(box);
  await page.mouse.move(box.x+box.width/2,box.y+box.height/2);await page.mouse.down();await page.mouse.move(box.x+box.width/2+28,box.y+box.height/2+18,{steps:6});await page.mouse.up();
  await until(async()=>(await snapshot()).file.pages[0].children[0].children[0].styles.width!==before,'resize save');
 });
 await check('Token create, edit, and delete persist',async()=>{
  await page.locator('[data-left-tab=theme]').click();await page.locator('[data-inspector-action=token-new]').click();
  await page.locator('#inspector-token-name').fill('--color-verification');await page.locator('#inspector-token-value').fill('#123456');
  await page.locator('[data-inspector-action=dialog-save]').click();
  await until(async()=>(await snapshot()).file.tokens.some(t=>t.name==='--color-verification'),'token create');
  await page.locator('[data-inspector-action=token-value][data-inspector-key="--color-verification"]').fill('#654321');
  await page.locator('[data-inspector-action=token-value][data-inspector-key="--color-verification"]').press('Tab');
  await until(async()=>(await snapshot()).file.tokens.some(t=>t.name==='--color-verification'&&t.value==='#654321'),'token edit');
  await page.locator('.token-name[data-inspector-key="--color-verification"]').click();await page.locator('[data-inspector-action=token-delete]').click();
  await until(async()=>!(await snapshot()).file.tokens.some(t=>t.name==='--color-verification'),'token delete');
  await page.locator('[data-left-tab=design]').click();
 });
 await check('Comment creation, reply, and resolution persist',async()=>{
  await page.keyboard.press('Control+k');await page.locator('#command-input').fill('Comments');await page.keyboard.press('Enter');
  await page.locator('#inspector-comment-input').fill('Review this design');await page.locator('[data-inspector-action=comment-post]').click();
  await until(async()=>(await snapshot()).file.comments.some(t=>t.messages.some(m=>m.text==='Review this design')),'comment');
  await page.locator('[data-inspector-action=comment-reply]').first().click();await page.locator('#inspector-reply-text').fill('Looks good');await page.locator('[data-inspector-action=dialog-save]').click();
  await until(async()=>(await snapshot()).file.comments.some(t=>t.messages.some(m=>m.text==='Looks good')),'reply');
  await page.locator('[data-inspector-action=comment-status]').first().click();
  await until(async()=>(await snapshot()).file.comments.some(t=>t.status==='resolved'),'resolve');
 });
 await check('Page creation and switching',async()=>{
  await page.locator('#add-page').click();await until(async()=>(await snapshot()).file.pages.length===2,'new page');
  const s=await snapshot();await page.locator(`[data-workspace-action=page][data-id="${s.file.pages[0].id}"]`).click();
  await page.waitForFunction(()=>document.querySelector('#world')?.textContent.includes('Hello WASM'));
 });
 await check('SSE remote edit updates text without reload',async()=>{
  const s=await snapshot(),heading=s.file.pages[0].children[0].children[0].children[0];
  await op('set_text_content',{updates:[{nodeId:heading.id,textContent:'Remote update received'}]});
  await until(async()=>(await page.locator('#world').textContent()).includes('Remote update received'),'SSE text');
 });
 await check('Presentation renders real design and exits',async()=>{
  await page.locator('#present-button').click();await page.waitForSelector('#presentation[open]');
  await page.waitForFunction(()=>document.querySelector('#present-frame')?.contentDocument?.body?.textContent.includes('Remote update received'));
  await page.locator('#presentation-scope').selectOption('all');
  await page.locator('[data-present=actual]').click();
  await page.locator('[data-present=close]').click();assert.equal(await page.locator('#presentation[open]').count(),0);
 });
 await check('Dashboard pins, search, view and tabs',async()=>{
  await page.locator('#strip-files').click();await page.waitForSelector('#files-view:not([hidden])');
  const card=page.locator('.files-row').filter({hasText:TEST_NAME});
  const fileId=await card.getAttribute('data-file-id');await card.locator('.files-pin').click();await until(async()=>(await snapshot()).pinnedFileIds.includes(fileId),'pin save');await page.locator('#files-filter-pinned').click();
  await page.locator('#files-search').fill(TEST_NAME);await until(async()=>await page.locator('.files-row').count()===1,'dashboard filtered result');
  await page.locator('#files-list-toggle').click();assert.match(await page.locator('#files-list').getAttribute('class'),/list-view/);
  await card.locator('.files-open').click();await page.waitForSelector('#files-view[hidden]',{state:'attached'});
 });
 await check('Team settings and recoverable connection error',async()=>{
  await page.locator('#connection').click();await page.locator('#dialog summary').first().click();await page.waitForSelector('#team-server');
  await page.locator('#team-server').fill('not a valid server');await page.locator('[data-service=team-save]').click();
  await until(async()=>Boolean((await page.locator('.dialog-error').textContent()).trim()),'team validation error');
  assert(await page.locator('#dialog').getAttribute('open')!==null);await page.locator('#dialog [data-close-dialog]').first().click();
 });
 await check('HTML export produces a download',async()=>{
  await page.locator('#export-button').click();await page.locator('#ex-format').selectOption('html');
  const download=page.waitForEvent('download');await page.locator('[data-action=export-go]').click();const d=await download;assert.match(d.suggestedFilename(),/\.html$/);
 });
 await check('Tool dock stays clear of fitted artwork in narrow windows',async()=>{
  for(const width of [1060,820,801,800,640,560]){
   await page.setViewportSize({width,height:720});
   await page.locator('#world [data-board]').first().waitFor({state:'attached'});
   // Earlier checks leave the inspector open, which is a drawer over the canvas at this size.
   if(width<=640&&await page.locator('#app.inspector-open').count())await page.locator('.mobile-inspector-toggle').click();
   await page.locator('#canvas').focus();await page.keyboard.press('Control+a');await page.keyboard.press('Shift+1');await page.waitForTimeout(300);
   const state=await page.evaluate(()=>{
    const rect=e=>e.getBoundingClientRect(),dock=rect(document.querySelector('#rail')),canvas=rect(document.querySelector('#canvas'));
    const shown=[...document.querySelectorAll('#world [data-board] [data-id], #selection .size-badge')].map(rect).filter(r=>r.width);
    const tools=[...document.querySelectorAll('#rail .tool')].filter(t=>{const r=rect(t);return t.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));});
    return {shown:shown.length,badge:Boolean(document.querySelector('#selection .size-badge')),lowest:Math.max(...shown.map(r=>r.bottom)),dock:dock.top,tools:tools.length,inside:dock.left>=canvas.left&&dock.right<=canvas.right};
   });
   assert(state.shown&&state.badge&&state.inside&&state.tools===8&&state.lowest<=state.dock,`${width}px: ${JSON.stringify(state)}`);
  }
  await page.setViewportSize({width:1600,height:1000});
 });
 const screenshot=path.join(ui,'tests','editor.png');await page.screenshot({path:screenshot});result.screenshots.push(screenshot);
 assert.deepEqual(errors,[],'Browser runtime errors');
 result.runtimeScripts=runtime;result.requestFailures=failed;
 console.log(JSON.stringify(result,null,2));
 await fs.writeFile(path.join(ui,'tests','browser-result.json'),JSON.stringify(result,null,2));
}catch(e){
 await page.screenshot({path:path.join(ui,'tests','failure.png')}).catch(()=>{});
 console.error(JSON.stringify({errors,failed,toast:await page.locator('#toast').textContent().catch(()=>''),dialog:await page.locator('#dialog').textContent().catch(()=>''),body:await page.locator('body').innerText().catch(()=> '')},null,2));throw e;
}finally{await browser.close();}
