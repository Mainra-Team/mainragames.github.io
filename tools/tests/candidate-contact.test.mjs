import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';import {fileURLToPath} from 'node:url';import {createRequire} from 'node:module';
const require=createRequire(import.meta.url), root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const {enabled,transport,controller}=require('../../Assets/js/contact-inbox.js');
const {validateContactMessage}=require('../../Assets/js/contact-validation.js');
const config={url:'https://kkohnouumrfyurrsgluv.supabase.co',key:'sb_publishable_fixture',catalogMode:'candidate-public-v1',contactMode:'candidate-inbox-v1'};
const fields={name:'Fixture',email:'fixture@example.test',subject:'Hello',message:'Testing only',website_hp:''};
const ids=()=>{let i=0;return ()=>String(++i)};
test('only exact candidate mode and publishable key enables contact; no old or missing approval',()=>{
 assert(enabled(config));
 for(const bad of [{url:'https://old.example'},{key:'sb_secret_forbidden'},{catalogMode:''},{contactMode:''},{}]){
  if(Object.keys(bad).length===0){assert.equal(enabled(bad),false);continue;}
  assert.equal(enabled({...config,...bad}),false);
  assert.throws(()=>transport({...config,...bad},()=>assert.fail('must not fetch')),/held/);
 }
});
test('contact transport makes exactly one candidate RPC POST; no auth session, direct table or fallback',async()=>{
 const calls=[];const fetcher=async(url,opts)=>{calls.push({url,opts});return Response.json({status:'accepted'})};
 assert.equal(await transport(config,fetcher)({id:'fixture-id',value:fields},new AbortController().signal),'accepted');
 assert.equal(calls.length,1);const {url,opts}=calls[0];
 assert.equal(url,config.url+'/rest/v1/rpc/submit_site_contact_v1');assert.equal(opts.method,'POST');assert.equal(opts.credentials,'omit');assert.equal(opts.redirect,'error');assert.equal(opts.headers.Authorization,undefined);
 assert.deepEqual(JSON.parse(opts.body),{p_submission_id:'fixture-id',p_name:fields.name,p_email:fields.email,p_subject:fields.subject,p_message:fields.message,p_website_hp:''});
 await assert.rejects(transport(config,async()=>Response.json({message:'private server detail'},{status:500}))({id:'fixture',value:fields}),e=>!e.message.includes('private server detail'));
});
test('success clears receipt only after confirmed acceptance; double clicks cannot send twice',async()=>{
 const sent=[];let finish;const c=controller(x=>{sent.push(x);return new Promise(r=>{finish=r})},{newId:ids()});
 const p=c.submit(fields);assert(c.running());assert.equal((await c.submit(fields)).status,'working');
 await Promise.resolve();assert.equal(sent.length,1);finish('accepted');assert.equal((await p).status,'accepted');assert(!c.uncertain());
 const again=c.submit(fields);await Promise.resolve();assert.equal(sent[1].id,'2');finish('accepted');await again;
});
test('abort/timeout keeps same receipt and draft; late response ignored; edited ambiguous draft needs explicit abandonment',async()=>{
 let resolve;const calls=[];const c=controller((row)=>{calls.push(row);return new Promise(r=>resolve=r)},{newId:ids(),timeout:1000});
 const p=c.submit(fields);await Promise.resolve();c.cancel();assert.equal((await p).status,'unknown');resolve('accepted');assert(c.uncertain());
 assert.equal((await c.submit({...fields,message:'changed'})).status,'previous_unknown');assert.equal(calls.length,1);
 const retry=c.submit(fields);await Promise.resolve();assert.equal(calls[1].id,calls[0].id);resolve('busy');assert.equal((await retry).status,'busy');assert(c.uncertain());
 const p2=c.submit(fields);await Promise.resolve();resolve('accepted');assert.equal((await p2).status,'accepted');assert(!c.uncertain());
 const p3=c.submit(fields);await Promise.resolve();c.cancel();await p3;assert(c.abandon());const p4=c.submit({...fields,message:'new'});await Promise.resolve();assert.notEqual(calls.at(-1).id,calls.at(-2).id);resolve('accepted');await p4;
});
test('timeout returns honest unknown; no automatic retries; manual same receipt',async()=>{
 const calls=[];const c=controller(x=>{calls.push(x);return new Promise(()=>{})},{newId:ids(),timeout:8});
 assert.equal((await c.submit(fields)).status,'unknown');assert.equal(calls.length,1);assert.equal((await c.submit(fields)).status,'unknown');assert.equal(calls[0].id,calls[1].id);
});
test('honeypot and malformed fields never call transport; no invented success',async()=>{
 const c=controller(()=>assert.fail('invalid sent'),{newId:ids()});
 for(const bad of [{...fields,website_hp:'bot'},{...fields,email:'not-email'},{...fields,name:'x\u0001'},{...fields,message:'x'.repeat(3001)}])assert.equal((await c.submit(bad)).status,'invalid_input');
 assert.equal(validateContactMessage({...fields,message:'Two\r\nlines'}).value.message,'Two\nlines');
});
test('SQL exposes only bounded anon RPC, no direct contact grants or outbound; lock precedes insert',()=>{
 const sql=fs.readFileSync(path.join(root,'tools/cutover/candidate-contact-rpc.sql'),'utf8');
 assert.match(sql,/security definer\s+set search_path = ''/i);assert.match(sql,/grant execute on function public\.submit_site_contact_v1\([^)]*\) to anon;/i);
 assert.doesNotMatch(sql,/grant (?:insert|update|delete|select) on public\.contact_messages|net\.http_|extensions\.http_|pg_cron|pg_net/i);
 assert(sql.indexOf('pg_try_advisory_xact_lock')<sql.indexOf('insert into public.contact_messages'));
 assert.match(sql,/from public,anon,authenticated,service_role;/i);assert.match(sql,/v_email_hour>=5 or v_hour>=30 or v_day>=100/);assert.match(sql,/>=2000/);
});
test('HTML form disabled before candidate approval, manual mailto and no default credential/form leakage',()=>{
 const html=fs.readFileSync(path.join(root,'index.html'),'utf8');
 assert.match(html,/form-action 'none'/);assert.match(html,/<form id="contactForm" method="post"/);assert.match(html,/<fieldset disabled/);
 assert.match(html,/mailto:mainragames@gmail\.com/);assert.match(html,/contact-inbox\.js\?v=candidate-prod-1/);
 const site=fs.readFileSync(path.join(root,'Assets/js/site.js'),'utf8');assert.doesNotMatch(site,/formspree|\.insert\(/);
});
