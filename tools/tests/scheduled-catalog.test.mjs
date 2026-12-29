import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const {publicConfig,playRows,fromCms,makeExport,mirror}=require('../scheduled-catalog');
const {gate,run}=require('../scheduled-feed');
const cfg=publicConfig();
const listing=n=>({appId:'com.mainra.'+n,developerId:'6814346565652097883',title:n,description:'new',url:'https://play.google.com/store/apps/details?id=com.mainra.'+n});
const play=playRows(['one','two'].map(listing));
const curated={...play[0],title:'Editor title',description:'Manual',featured:true,platform:'Windows / Android',custom:'preserve'};
const baseline={games:[curated],highlight:{gameId:curated.id,lastUpdated:'2020-01-01',active:true},extension:{unchanged:true}};
const offline=async()=>{throw Error('unavailable')};
const make=(base,rows,cms)=>makeExport({baseline:base,play:rows,readCms:async()=>cms});
test('Play listing must match the owner and a correctly validated destination',()=>{
    assert.throws(()=>playRows([{...listing('two'),developerId:'another'}]),/publisher/);
    assert.throws(()=>playRows([{...listing('two'),url:'https://example.com/'}]),/playLink/);
    assert.equal(playRows([{...listing('two'),ratings:412}])[0].rating,null);
});
test('offline and missing credentials: append-only; no reorders, metadata overwrite, highlights or timestamp churn',async()=>{
    const r=await makeExport({baseline,play,readCms:offline});
    assert.equal(r.degraded,true);
    assert.deepEqual(r.data,{...baseline,games:[curated,play[1]]});
    const again=await makeExport({baseline:r.data,play:[play[1]],readCms:offline});
    assert.deepEqual(again.data,r.data);
});
test('readable CMS with missing mirror still publishes new Play discovery after curated entries',async()=>{
    const r=await make(baseline,play,{games:[{...curated,title:'Newest CMS title'}]});
    assert.deepEqual(r.data.games.map(x=>x.title),['Newest CMS title','two']);
    assert.equal(r.data.games[0].custom,'preserve');
    assert.deepEqual(r.data.highlight,baseline.highlight);
    assert.equal(r.degraded,true);
});
test('independent complete CMS export if scraper fails, including explicit disable and existing extensions',async()=>{
    const r=await make(baseline,null,{games:[{...curated,title:'Changed'}],highlight:{active:false}});
    assert.equal(r.data.games[0].title,'Changed'); assert.deepEqual(r.data.highlight,{active:false}); assert.equal(r.degraded,true);
    assert.deepEqual(r.data.extension,baseline.extension);
});
test('both sources unavailable or empty: refuse publish; smaller/stale CMS cannot silently delete cached games',async()=>{
    await assert.rejects(makeExport({baseline,play:null,readCms:offline}),/Neither public/);
    const base={...baseline,games:[curated,play[1]]};
    const changed={...curated,title:'Day two CMS edit'};
    const r=await make(base,[play[1]],{games:[changed]});
    assert.equal(r.degraded,true);assert.deepEqual(r.data.games,[changed,play[1]]);
    const noPlay=await make(base,null,{games:[changed]});
    assert.equal(noPlay.degraded,true);assert.deepEqual(noPlay.data.games,[changed,play[1]]);
});
test('only complete, field-projected public CMS reads accepted; second HTTP failure cannot produce partial snapshot',async()=>{
    const row={...curated,sort_order:8,private_field:'NEVER-EXPOSE'};
    let requests=[];
    const read=(range,status)=>async(url,opts)=>{
        requests.push({url,opts});
        return url.includes('/games?') ? Response.json([row],{headers:{'content-range':range}})
            : Response.json([{value:baseline.highlight}],{status});
    };
    const got=await fromCms(cfg,read('0-0/1',200));
    assert.equal(got.maxSort,8);assert.equal(got.games[0].private_field,undefined);
    assert.ok(requests.every(q=>!q.opts.headers.Authorization && !q.url.includes('select=*')));
    await assert.rejects(fromCms(cfg,read('0-0/2',200)),/incomplete/);
    await assert.rejects(fromCms(cfg,read('0-0/1',403)),/403/);
    await assert.rejects(fromCms(cfg,async url=>url.includes('/games?')?Response.json([{}],{headers:{'content-range':'0-0/1'}}):Response.json([])),/malformed/);
});
test('mirror sends only verified new rows using ignore-duplicates; no update, delete, or highlight write',async()=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'catalog-test-'));
    const file=path.join(dir,'discovery.json');fs.writeFileSync(file,JSON.stringify(play));
    const keys=['SUPABASE_URL','SUPABASE_SECRET_KEY'];const old=keys.map(k=>process.env[k]);
    try {
        process.env.SUPABASE_URL=cfg.url; process.env.SUPABASE_SECRET_KEY='test-key-only';
        const writes=[];
        const fake=async(url,o)=>{
            if(o.method==='POST'){writes.push({url,o});return new Response(null,{status:201})}
            return url.includes('/games?') ? Response.json([{...curated,sort_order:44}],{headers:{'content-range':'0-0/1'}}) : Response.json([]);
        };
        await mirror(file,cfg,fake);
        assert.equal(writes.length,1);
        assert.match(writes[0].o.headers.Prefer,/ignore-duplicates/);
        assert.match(writes[0].url,/\/games\?/);
        assert.deepEqual(JSON.parse(writes[0].o.body).map(g=>[g.id,g.sort_order]),[[play[1].id,45]]);
        process.env.SUPABASE_URL='https://wrong.example';
        await assert.rejects(mirror(file,cfg,()=>assert.fail('No network on project mismatch')),/does not match/);
    }finally{
        keys.forEach((k,i)=>{if(old[i]===undefined)delete process.env[k];else process.env[k]=old[i]});
        fs.unlinkSync(file);fs.rmdirSync(dir);
    }
});
test('private gate checks per feed, no credentials leaked, never starts held or unavailable scripts',()=>{
    const env={SUPABASE_URL:cfg.url,SUPABASE_SECRET_KEY:'fixture',GOOGLE_SERVICE_ACCOUNT_JSON:'fixture'};
    for(const f of ['tracks','listings','conversions','../other'])assert.match(gate(f,env,cfg.url),/held/);
    assert.match(gate('reviews',env,cfg.url),/legacy/);
    assert.match(gate('reviews',{REVIEW_IMPORT_VERIFIED:'true'},cfg.url),/missing/);
    assert.equal(gate('vitals',env,cfg.url),null);
    assert.match(gate('vitals',{...env,SUPABASE_URL:'https://not-the-project'},cfg.url),/does not match/);
    assert.equal(run('reviews',env,()=>assert.fail('must not start')),1);
    let invoked=0;
    assert.equal(run('vitals',env,()=>{invoked++;return {status:1}}),1);
    assert.equal(run('inappproducts',env,()=>{invoked++;return {status:0}}),0);assert.equal(invoked,2);
});
test('workflow limits publishing to main with no forced/rebased snapshots, public stage independent, no browser install scripts',()=>{
    const wf=fs.readFileSync(fileURLToPath(new URL('../../.github/workflows/scheduled-sync.yml',import.meta.url)),'utf8');
    assert.doesNotMatch(wf,/secrets\.|scheduled-feed\.js|scheduled-catalog\.js mirror/);assert.doesNotMatch(wf,/contents:\s*write|git push|git commit/);
    assert.doesNotMatch(wf,/git pull|git push --force|git rebase|--allow-temporary-play-edit/);
    assert.match(wf,/if: github.ref == 'refs\/heads\/main'/);assert.match(wf,/permissions:\s+contents: read/);
});
