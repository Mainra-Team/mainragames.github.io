'use strict';
const test=require('node:test'), assert=require('node:assert/strict');
const create=require('../assets/candidate-admin-client.js');
const CONFIG={mode:'candidate-readonly-v1',url:'https://kkohnouumrfyurrsgluv.supabase.co',key:'sb_publishable_fixture_only'};
const UID='01234567-89ab-cdef-0123-456789abcdef', EMAIL='studio-fixture@example.invalid';
const TOKEN={access_token:'fixture-access',refresh_token:'fixture-refresh',expires_in:3600};
const allowed=new Set(['games','site_settings','admin_users','game_reviews','game_vitals_metrics','game_conversion_metrics','game_inapp_products','game_voided_purchases','social_broadcasts','contact_messages']);
function fixture(opts={}) {
 const calls=[];
 const fetch=async (raw,init)=>{
   const u=new URL(raw);
   calls.push({path:u.pathname,method:init.method,query:u.searchParams,headers:init.headers,body:init.body});
   assert.equal(u.origin,CONFIG.url);assert.equal(init.redirect,'error');assert.equal(init.credentials,'omit');
   if(u.pathname==='/auth/v1/token'){
      assert.equal(init.method,'POST');const body=JSON.parse(init.body);
      if(u.searchParams.get('grant_type')==='password') {assert.equal(body.email,EMAIL); assert.equal(body.password,'synthetic-only');}
      else {assert.equal(u.searchParams.get('grant_type'),'refresh_token');assert.equal(body.refresh_token,TOKEN.refresh_token);}
      return Response.json(TOKEN);
   }
   if(u.pathname==='/auth/v1/user'){
      assert.equal(init.method,'GET');
      return Response.json({id:UID,email:opts.wrongUser?'not-admin@example.invalid':EMAIL});
   }
   if(u.pathname==='/auth/v1/logout'){
      assert.equal(init.method,'POST');assert.equal(u.search,'?scope=local');return new Response(null,{status:204});
   }
   const table=u.pathname.split('/').pop();
   assert.ok(allowed.has(table),u.pathname);
   assert.equal(init.method,'GET');assert.ok(init.headers.Authorization.includes('fixture-access'));
   assert.ok(!u.searchParams.get('select').includes('*'));
   if(table==='admin_users'){
      assert.equal(u.searchParams.get('user_id'),'eq.'+UID);assert.equal(u.searchParams.get('select'),'user_id');
      return Response.json(opts.denied?[]:[{user_id:UID}]);
   }
   if(table==='site_settings')assert.equal(u.searchParams.get('key'),'eq.highlight');
   assert.ok(!u.searchParams.get('select').includes('purchase_token'));assert.ok(!u.searchParams.get('select').includes('raw_payload'));
   if(table===opts.unavailable)return new Response('synthetic inaccessible',{status:404});
   return Response.json([{id:'fixture',title:'synthetic row'}]);
 };
 return {calls,fetch};
}
test('held configs and malformed email fail closed with zero IO', async()=>{
 let calls=0;
 for(const cfg of [{...CONFIG,mode:'other'},{...CONFIG,url:'https://old.example.invalid'},{...CONFIG,key:'sb_secret_fixture'}]){
   const client=create(cfg,()=>{calls++});
   assert.equal(client.ready,false);
   await assert.rejects(client.signIn(EMAIL,'synthetic-only'),/HELD/);
 }
 const client=create(CONFIG,()=>{calls++});
 await assert.rejects(client.signIn('malformed-email','synthetic-only'),/AUTH/);
 await assert.rejects(client.readTab('catalog'),/AUTH/);
 await assert.rejects(client.readTab('rpc'),/BLOCKED/);
 assert.equal(calls,0);
});
test('verified getUser and exact self-membership before every private tab; all routes are read only',async()=>{
 const {fetch,calls}=fixture(), client=create(CONFIG,fetch);
 assert.deepEqual(await client.signIn(EMAIL,'synthetic-only'),{email:EMAIL});
 assert.deepEqual(calls.map(x=>x.path),['/auth/v1/token','/auth/v1/user','/rest/v1/admin_users']);
 for(const tab of ['catalog','reviews','analytics','commerce','social','inbox','access']){
   const before=calls.length;
   const result=await client.readTab(tab);
   assert.equal(calls[before].path,'/auth/v1/user');
   assert.equal(calls[before+1].path,'/rest/v1/admin_users');
   assert.equal(result.results.some(x=>x.error),false);
   assert.doesNotMatch(JSON.stringify(result),/fixture-(access|refresh)/);
 }
 assert.ok(calls.some(x=>x.path==='/rest/v1/contact_messages'));
 assert.ok(!calls.some(x=>x.path.startsWith('/rest/')&&x.method!=='GET'));
 await client.signOut();
 assert.equal(calls.at(-1).path,'/auth/v1/logout');
 await assert.rejects(client.readTab('inbox'),/AUTH/);
});
test('wrong user and missing allowlist never read private rows',async()=>{
 for(const opts of [{wrongUser:true},{denied:true}]){
   const {fetch,calls}=fixture(opts), client=create(CONFIG,fetch);
   await assert.rejects(client.signIn(EMAIL,'synthetic-only'),/AUTH/);
   await assert.rejects(client.readTab('social'),/AUTH/);
   assert.ok(calls.every(x=>['/auth/v1/token','/auth/v1/user','/auth/v1/logout','/rest/v1/admin_users'].includes(x.path)));
 }
});
test('cancel and signout fence late login/read results even if fetch ignores abort',async()=>{
 const {fetch,calls}=fixture();
 let resolveToken;
 const client=create(CONFIG,(raw,init)=>{
   if(new URL(raw).pathname==='/auth/v1/token')return new Promise(resolve=>{resolveToken=resolve;});
   return fetch(raw,init);
 });
 const pending=client.signIn(EMAIL,'synthetic-only');
 client.cancel();resolveToken(Response.json(TOKEN));
 await assert.rejects(pending,/STALE/);
 assert.equal(calls.some(x=>x.path==='/auth/v1/user'),false);
 const f=fixture();let delayed;
 const active=create(CONFIG,(raw,init)=>{
   if(new URL(raw).pathname==='/rest/v1/contact_messages')return new Promise(resolve=>{delayed=resolve;});
   return f.fetch(raw,init);
 });
 await active.signIn(EMAIL,'synthetic-only');
 const reading=active.readTab('inbox');
 while(!delayed)await new Promise(resolve=>setImmediate(resolve));
 await active.signOut();
 delayed(Response.json([{message:'must not appear'}]));
 await assert.rejects(reading,/STALE/);
 await assert.rejects(active.readTab('inbox'),/AUTH/);
});
test('expiry refreshes only candidate token and revalidates user; unavailable table stays honest',async()=>{
 let now=0;
 const {fetch,calls}=fixture({unavailable:'game_vitals_metrics'}), client=create(CONFIG,fetch,()=>now);
 await client.signIn(EMAIL,'synthetic-only');
 now=3590000;
 const snapshot=await client.readTab('analytics');
 assert.equal(calls[3].query.get('grant_type'),'refresh_token');
 assert.equal(calls[4].path,'/auth/v1/user');
 assert.equal(calls[5].path,'/rest/v1/admin_users');
 assert.deepEqual(snapshot.results.map(x=>[x.key,!!x.error]),[['vitals',true],['conversions',false]]);
});
test('auth network failure during read discards the session and no private data fetched',async()=>{
 const f=fixture();let denied=false;
 const client=create(CONFIG,(raw,init)=>denied&&new URL(raw).pathname==='/auth/v1/user'
   ? Promise.resolve(new Response('synthetic',{status:401})) : f.fetch(raw,init));
 await client.signIn(EMAIL,'synthetic-only');denied=true;
 await assert.rejects(client.readTab('inbox'),/AUTH/);
 await assert.rejects(client.readTab('inbox'),/AUTH/);
 assert.ok(!f.calls.some(x=>x.path==='/rest/v1/contact_messages'));
});

test('fresh Auth identity binds entered email; refresh cannot swap account or identity',async()=>{
 let now=0;let switched=false;const f=fixture();const c=create(CONFIG,(raw,opts)=>new URL(raw).pathname==='/auth/v1/user'&&switched ? Promise.resolve(Response.json({id:UID,email:'swapped@example.invalid'})):f.fetch(raw,opts),()=>now);
 const who=await c.signIn(' STUDIO-FIXTURE@EXAMPLE.INVALID ','synthetic-only');assert.equal(who.email,EMAIL);
 now=3590000;switched=true;await assert.rejects(c.readTab('inbox'),/AUTH/);assert.ok(!f.calls.some(x=>x.path==='/rest/v1/contact_messages'));
});
