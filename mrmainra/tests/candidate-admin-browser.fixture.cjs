'use strict';
// Run independently of a real browser session. Requires installed Puppeteer and
// a Chromium executable, configured with environment variables below.
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const root=path.resolve(__dirname,'../..');
const puppeteer=require(require.resolve('puppeteer',{paths:[process.env.PUPPETEER_TOOLS || path.join(root,'tools')]}));
const exe=process.env.FIXTURE_CHROMIUM;
if(!exe)throw new Error('FIXTURE_CHROMIUM required');
(async()=>{
 let browser, server;
 try{
   let activate=false;
   const allow=new Set(['/mrmainra/index.html','/mrmainra/assets/candidate-admin-config.js','/mrmainra/assets/candidate-admin-client.js','/mrmainra/assets/candidate-admin-ui.js','/mrmainra/assets/candidate-admin.css','/Assets/img/LogoMainraGames.png']);
   server=http.createServer((req,res)=>{
      const p=new URL(req.url,'http://127.0.0.1').pathname;
      if(!allow.has(p)){res.writeHead(404);return res.end();}
      if(p==='/mrmainra/assets/candidate-admin-config.js'){
        res.writeHead(200,{'Content-Type':'text/javascript; charset=utf-8','Cache-Control':'no-store'});
        return res.end("window.MAINRA_ADMIN_MODE='"+(activate?"candidate-readonly-v1":"")+"';window.MAINRA_ADMIN_URL='https://kkohnouumrfyurrsgluv.supabase.co';window.MAINRA_ADMIN_PUBLISHABLE_KEY='sb_publishable_fixture_only';");
      }
      const ext=path.extname(p), type={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.png':'image/png'}[ext];
      res.writeHead(200,{'Content-Type':type,'Cache-Control':'no-store'});
      fs.createReadStream(path.join(root,p.slice(1))).pipe(res);
   });
   await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
   const local='http://127.0.0.1:'+server.address().port;
   browser=await puppeteer.launch({executablePath:exe,headless:true, args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
   const page=await browser.newPage(); page.setDefaultTimeout(7000);
   await page.setViewport({width:1180,height:800});
   const offsite=[];const jsErrors=[];
   page.on('pageerror',e=>jsErrors.push(e.message)); page.on('console',msg=>{if(msg.type()==='error') console.log('Chromium error: '+msg.text());});
   await page.setRequestInterception(true);
   page.on('request',req=>{if(req.url().startsWith(local+'/'))void req.continue();else {offsite.push('blocked external request');void req.abort();}});
   await page.evaluateOnNewDocument(()=>{
      const uid='01234567-89ab-cdef-0123-456789abcdef';
      const fx=window.__fixture={calls:[],denied:true,delay:false,finish:null,scriptRan:false};
      window.fetch=async(raw,init)=>{
        const u=new URL(raw),method=init.method;
        if(u.origin!=='https://kkohnouumrfyurrsgluv.supabase.co')throw Error('unexpected origin');
        fx.calls.push({path:u.pathname,method,query:u.search});
        if(u.pathname==='/auth/v1/token'){
          const payload={access_token:'synthetic-token',refresh_token:'synthetic-refresh',expires_in:3600};
          if(fx.delay)return new Promise(resolve=>{fx.finish=()=>resolve(Response.json(payload));});
          return Response.json(payload);
        }
        if(u.pathname==='/auth/v1/user')return Response.json({id:uid,email:'studio-fixture@example.invalid'});
        if(u.pathname==='/auth/v1/logout')return new Response(null,{status:204});
        if(method!=='GET')throw Error('mutation blocked');
        if(u.pathname==='/rest/v1/admin_users')return Response.json(fx.denied?[]:[{user_id:uid}]);
        if(u.pathname==='/rest/v1/games')return Response.json([{title:'Fixture Game',id:'com.example.fixture',category:'Puzzle',status:'Released'}]);
        if(u.pathname==='/rest/v1/site_settings')return Response.json([{key:'highlight',value:{gameId:'com.example.fixture',customTitle:'Fixture Featured',active:true}}]);
        if(u.pathname==='/rest/v1/contact_messages')return Response.json([{name:'Synthetic Sender',email:'test@example.invalid',subject:'Fixture Subject',message:'<img src=x onerror=window.__fixture.scriptRan=true>',status:'unread'}]);
        if(u.pathname==='/rest/v1/game_vitals_metrics')return new Response('synthetic unavailable',{status:404});
        if(u.pathname.startsWith('/rest/v1/'))return Response.json([]);
        throw Error('route not allowed');
      };
   });
   await page.goto(local+'/mrmainra/index.html',{waitUntil:'load'});
   assert.equal(await page.$eval('#loginBtn',el=>el.disabled),true);
   assert.equal(await page.$eval('#adminShell',el=>el.hidden),true);
   assert.deepEqual(await page.evaluate(()=>window.__fixture.calls),[]);
   activate=true;
   await page.reload({waitUntil:'load'});
   console.log('Held default and activated synthetic fixture verified');
   const wait=selector=>page.waitForSelector(selector,{visible:true,timeout:3000});
   const login=async()=>{
      await page.$eval('#loginEmail',el=>el.value='studio-fixture@example.invalid');
      await page.$eval('#loginPassword',el=>el.value='synthetic-only');
      await page.click('#loginBtn');
   };
   assert.equal(await page.$eval('#adminShell',el=>el.hidden),true);
   await login();
   await page.waitForFunction(()=>document.querySelector('#loginStatus').textContent.includes('tidak valid'));
   assert.equal(await page.$eval('#adminShell',el=>el.hidden),true);
   console.log('Denied auth tested'); assert.deepEqual(await page.evaluate(()=>window.__fixture.calls.filter(c=>c.path.startsWith('/rest/')).map(c=>c.path)),['/rest/v1/admin_users']);
   await page.evaluate(()=>{window.__fixture.denied=false;window.__fixture.delay=true});
   await login();
   await page.waitForFunction(()=>!!window.__fixture.finish);
   console.log('Delayed token simulated'); await page.click('#cancelBtn');
   await page.evaluate(()=>{window.__fixture.finish();window.__fixture.delay=false});
   await page.waitForFunction(()=>document.querySelector('#loginStatus').textContent.includes('dibatalkan'));
   assert.equal(await page.$eval('#adminShell',el=>el.hidden),true);
   await login();
   console.log('Cancel tested'); await wait('#adminShell');
   await page.waitForFunction(()=>document.querySelector('#tabContent').textContent.includes('Fixture Game'));
   assert.ok(await page.$eval('#tabContent',el=>el.textContent.includes('Fixture Featured')));
   console.log('Catalog tested'); for(const tab of ['reviews','analytics','commerce','social','inbox','access']){
      console.log('Testing tab '+tab); await page.click('[data-tab="'+tab+'"]');
      await page.waitForFunction(()=>!document.querySelector('#refreshBtn').disabled);
      assert.equal(await page.$eval('#integrationControls',el=>[...el.querySelectorAll('button')].every(b=>b.disabled&&b.textContent.includes('nonaktif'))),true);
      if(tab==='analytics')assert.ok(await page.$eval('#tabContent',el=>el.textContent.includes('Data tidak tersedia')));
      if(tab==='inbox'){
         assert.ok(await page.$eval('#tabContent',el=>el.textContent.includes('unread')&&el.textContent.includes('<img src=x')));
         assert.equal(await page.$eval('#tabContent',el=>el.querySelectorAll('img').length),0);
         assert.equal(await page.evaluate(()=>window.__fixture.scriptRan),false);
         await page.type('#filter','does-not-match');
         assert.ok(await page.$eval('#tabContent',el=>el.textContent.includes('Tidak ada hasil')));
         await page.click('#refreshBtn');
         await page.waitForFunction(()=>!document.querySelector('#refreshBtn').disabled);
         assert.ok(await page.$eval('#tabContent',el=>el.textContent.includes('unread')));
      }
   }
   await page.setViewport({width:390,height:844});
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
   await page.click('#logoutBtn');
   await wait('#loginView');
   assert.equal(await page.$eval('#adminShell',el=>el.hidden),true);
   assert.equal(await page.$eval('#tabContent',el=>el.textContent),'');
   assert.equal(await page.evaluate(()=>localStorage.length+sessionStorage.length),0);
   const calls=await page.evaluate(()=>window.__fixture.calls);
   assert.ok(calls.some(c=>c.path==='/rest/v1/contact_messages'));
   assert.ok(calls.filter(c=>c.path.startsWith('/rest/')).every(c=>c.method==='GET'));
   assert.ok(calls.filter(c=>c.method==='POST').every(c=>['/auth/v1/token','/auth/v1/logout'].includes(c.path)));
   assert.equal(offsite.length,0); assert.equal(jsErrors.length,0);
   console.log('PASS isolated Chromium: denied/allowlisted login, cancellation, all seven tabs, unavailable state, disabled mutation controls, inbox XSS-safe and status unchanged, filter/refresh, mobile overflow, logout/session purge, no offsite network.');
 }finally{
   if(browser)await browser.close();
   if(server)await new Promise(resolve=>server.close(resolve));
 }
})().catch(err=>{console.error(err.message);process.exitCode=1});
