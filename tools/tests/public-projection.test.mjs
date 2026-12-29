import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';import {createRequire} from 'node:module';import {fileURLToPath} from 'node:url';
const require=createRequire(import.meta.url);
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const base=JSON.parse(fs.readFileSync(path.join(root,'tools/cutover/v1-public-seed.json'),'utf8'));
const {validateSnapshot,decodeProjection,chooseSnapshot,loadProjection,GAME_COLUMNS,META_COLUMNS,GAME_TABLE,META_TABLE,CANDIDATE}=require('../../Assets/js/public-catalog');
const {seed,makeSql}=require('../cutover/prepare-public-catalog.cjs');
const {plan}=require('../cutover/sync-static-catalog.cjs');
const sanitized=validateSnapshot(base), prepared=seed(base), clone=x=>structuredClone(x);
test('seed exactly five deployed listings, existing order and complete curated highlight; no historical game',()=>{
 assert.deepEqual(prepared.snapshot,base);assert.equal(prepared.rows.length,5);
 assert.equal(prepared.meta.gameId,'com.MainraGames.SquishyJellyMerge');
 assert(!prepared.rows.some(g=>g.id.toLowerCase().includes('indogamedev')));
 assert.equal(makeSql(base),fs.readFileSync(path.join(root,'tools/cutover/candidate-public-catalog.sql'),'utf8').replace(/\r\n/g,'\n'));
});
test('coherent projection is identical, whitelist strips extra fields including private metadata',()=>{
 const meta={...prepared.meta,internal_secret:'sentinel'},rows=prepared.rows.map(x=>({...x,private_sales:'sentinel'}));
 assert.deepEqual(decodeProjection(rows,meta,5),sanitized);
 assert(!JSON.stringify(decodeProjection(rows,meta,5)).includes('sentinel'));
});
test('partial/duplicate fields, mixed revision, unsafe URL, broken highlight and incomplete result rejected',()=>{
 assert.throws(()=>decodeProjection(prepared.rows.slice(1),prepared.meta,5),/partial/);
 assert.throws(()=>decodeProjection(prepared.rows,prepared.meta,6),/partial/);
 const rows=clone(prepared.rows);rows[1].revision='0'.repeat(64);assert.throws(()=>decodeProjection(rows,prepared.meta,5),/mixed/);
 rows[1]=clone(prepared.rows[1]);rows[1].id=rows[0].id;rows[1].appId=rows[0].appId;rows[1].playLink=rows[0].playLink;assert.throws(()=>decodeProjection(rows,prepared.meta,5),/duplicate/);
 rows[1]=clone(prepared.rows[1]);rows[1].image='https://external.example/private.png';assert.throws(()=>decodeProjection(rows,prepared.meta,5),/icon/);
 assert.throws(()=>decodeProjection(prepared.rows,{...prepared.meta,gameId:'not-visible'},5),/highlight/);
});
test('coherent but stale projection cannot replace updated/reordered/removed/new packages or curated highlight',()=>{
 const newer=clone(base);newer.games[0].title='Updated current title';newer.highlight.customTitle='Curated new title';
 const extra={...clone(base.games[0]),id:'com.mainra.latest',appId:'com.mainra.latest',playLink:'https://play.google.com/store/apps/details?id=com.mainra.latest'};
 newer.games=[...newer.games.slice(1),newer.games[0],extra];
 assert.deepEqual(chooseSnapshot(newer,sanitized),validateSnapshot(newer));
 const removed=clone(newer);removed.games=removed.games.filter(g=>g.id!==prepared.rows[0].id);
 assert.deepEqual(chooseSnapshot(removed,sanitized),validateSnapshot(removed));
 const old=clone(base);old.games.push({...extra,id:'com.mainragames.indogamedev',appId:'com.mainragames.indogamedev',playLink:'https://play.google.com/store/apps/details?id=com.mainragames.indogamedev'});
 assert.deepEqual(chooseSnapshot(base,validateSnapshot(old)),sanitized);
 assert.equal(chooseSnapshot(null,sanitized),null);
});
test('native anonymous candidate projection uses only two exact endpoints, no token/cookies, explicit columns/count/abort',async()=>{
 const calls=[],signal=new AbortController().signal,config={url:CANDIDATE,key:'sb_publishable_fixture',mode:'candidate-public-v1'};
 const fetcher=async(url,opts)=>{calls.push({url:new URL(url),opts});return url.includes(GAME_TABLE)?Response.json(prepared.rows,{headers:{'content-range':'0-4/5'}}):Response.json([prepared.meta]);};
 assert.deepEqual(await loadProjection(config,signal,fetcher),sanitized);
 assert.deepEqual(calls.map(x=>[x.url.origin,x.url.pathname,x.url.searchParams.get('select')]),[[CANDIDATE,'/rest/v1/'+GAME_TABLE,GAME_COLUMNS],[CANDIDATE,'/rest/v1/'+META_TABLE,META_COLUMNS]]);
 for(const call of calls){assert.equal(call.opts.signal,signal);assert.equal(call.opts.method,'GET');assert.equal(call.opts.headers.Authorization,undefined);assert.equal(call.opts.credentials,'omit');assert.equal(call.opts.redirect,'error')}
 assert.equal(calls[0].opts.headers.Prefer,'count=exact');assert.equal(calls[1].url.searchParams.get('catalog_id'),'eq.mainra');
 await assert.rejects(loadProjection({...config,url:'https://unrelated.example'},signal,()=>assert.fail('wrong origin fetch')),/held/);
 await assert.rejects(loadProjection(config,signal,async url=>url.includes(GAME_TABLE)?Response.json(prepared.rows,{headers:{'content-range':'0-4/6'}}):Response.json([prepared.meta])),/partial/);
});
test('scheduled discovery never auto-publishes a new or removed package or known historical IndoGameDev',()=>{
 const extra={...clone(base.games[0]),id:'com.mainra.latest',appId:'com.mainra.latest',playLink:'https://play.google.com/store/apps/details?id=com.mainra.latest'};
 const historical={...extra,id:'com.mainragames.indogamedev',appId:'com.mainragames.indogamedev',playLink:'https://play.google.com/store/apps/details?id=com.mainragames.indogamedev'};
 const changedExisting={...base.games[0],title:'Play changed title'};
 const report=plan(base,[changedExisting,extra,historical]);assert.deepEqual(report.data,sanitized);
 assert.deepEqual(report.held,[extra.id]);assert.deepEqual(report.historical,[historical.id]);
 const removed={...base,games:base.games.slice(1)};assert.deepEqual(plan(removed,[changedExisting]).held,[changedExisting.id]);
 const evolvingDeployed=JSON.parse(fs.readFileSync(path.join(root,'Assets/data/games-data.json'),'utf8'));
 assert.deepEqual(validateSnapshot(evolvingDeployed),chooseSnapshot(evolvingDeployed,sanitized));
});
test('cutover activation requires candidate-only flag and publishable key, historical connections and private services held',()=>{
 const client=fs.readFileSync(path.join(root,'Assets/js/public-catalog.js'),'utf8');
 assert(client.includes(CANDIDATE));assert.match(client,/candidate-public-v1/);assert.match(client,/credentials:'omit'/);assert.doesNotMatch(client,/Authorization|createClient/);
 for(const f of ['index.html','games.html']){const html=fs.readFileSync(path.join(root,f),'utf8');assert.doesNotMatch(html,/cdn\.jsdelivr|supabase-client\.js/);assert.match(html,/Content-Security-Policy/);}
 const workflow=fs.readFileSync(path.join(root,'.github/workflows/scheduled-sync.yml'),'utf8');
 assert(!/secrets\.|scheduled-feed\.js|scheduled-catalog\.js mirror|contents:\s*write|git (push|commit)/.test(workflow));
 assert.match(workflow,/sync-static-catalog\.cjs/);
 const loader=fs.readFileSync(path.join(root,'Assets/js/games-loader.js'),'utf8');
 assert.doesNotMatch(loader,/\.select\(['"]\*|from\(['"]games['"]\)/);
 const site=fs.readFileSync(path.join(root,'Assets/js/site.js'),'utf8');assert.doesNotMatch(site,/formspree|\.insert\(/);
});
