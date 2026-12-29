// Read-only discovery, insert-only mirror, conservative export. Each stage runs in a
// separate process: only mirror receives the service key; scraper never does.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { validateGames, writeGamesData } = require('./game-data-utils');
const devId = '6814346565652097883';
const dataFile = path.resolve(__dirname, '../Assets/data/games-data.json');
const PUBLIC_FIELDS = ['id','title','description','image','screenshots','playLink','category','status','releaseDate','featured','platform','rating','appId'];
const summary = line => {
    console.log(line);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, '- ' + line + '\n');
};
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);

function publicConfig() {
    // Use the exact public credentials shipped to browsers, never evaluate JavaScript.
    const source = fs.readFileSync(path.resolve(__dirname,'../Assets/js/supabase-config.js'),'utf8');
    const url = source.match(/^window\.SUPABASE_URL = '(https:\/\/[a-z0-9]+\.supabase\.co)';$/m)?.[1];
    const key = source.match(/^window\.SUPABASE_ANON_KEY = '(sb_publishable_[a-zA-Z0-9_-]+)';$/m)?.[1];
    if (!url || !key) throw new Error('Unsupported browser CMS configuration');
    return { url, key };
}
function playRows(apps) {
    if (!Array.isArray(apps)) throw new Error('Invalid developer listing');
    const games = apps.map(a => {
        if (String(a.developerId) !== devId || !/^[A-Za-z][\w]*(\.[A-Za-z][\w]*)+$/.test(a.appId)) {
            throw new Error('Unverified publisher or package ID');
        }
        const date = new Date(a.released);
        return { id:a.appId, title:a.title, short_description:a.summary || '', description:a.description || a.summary || '',
            image:a.icon || '', screenshots:a.screenshots || [], playLink:a.url,
            category:a.genre || 'Game', status:'Released', releaseDate:a.released && !isNaN(date) ? date.toISOString().slice(0,10) : null,
            featured:false, platform:'Android', rating:Number.isFinite(a.score) && a.score >= 0 && a.score <= 5 ? a.score : null, appId:a.appId };
    });
    return validateGames(games);
}
async function discover() {
    const {default: play} = await import('google-play-scraper');
    return playRows(await play.developer({devId,lang:'en',country:'us',fullDetail:true}));
}
function checkCatalog(data) {
    if (!data || !Array.isArray(data.games) || !data.games.length) throw new Error('Empty or invalid catalog');
    const ids = new Set(), packages = new Set();
    for (const g of data.games) {
        if (!g || typeof g.id !== 'string' || !g.id.trim() || typeof g.title !== 'string' || !g.title.trim() ||
            ids.has(g.id) || (g.appId && packages.has(g.appId))) throw new Error('Invalid or duplicate catalog identity');
        ids.add(g.id);
        if (g.appId) packages.add(g.appId);
    }
    if (data.highlight != null && (typeof data.highlight !== 'object' || Array.isArray(data.highlight) ||
        (data.highlight.active !== false && data.highlight.gameId && !ids.has(data.highlight.gameId)))) {
        throw new Error('Highlight is invalid or points to missing game');
    }
    return data;
}
function appendOnly(base, play) {
    checkCatalog(base);
    if (!play) return base;
    validateGames(play);
    const reserved = new Set(base.games.flatMap(g => [g.id, g.appId]).filter(Boolean));
    const additions = play.filter(g => !reserved.has(g.id));
    return additions.length ? { ...base, games: [...base.games, ...additions] } : base;
}
const readJson = file => JSON.parse(fs.readFileSync(file,'utf8'));
async function fromCms(cfg, fetcher = fetch) {
    const read = async (endpoint, ranged = false) => {
        const res = await fetcher(cfg.url + '/rest/v1/' + endpoint, {
            headers: { apikey: cfg.key, ...(ranged ? {Prefer:'count=exact', Range:'0-999'} : {}) },
            redirect:'error', signal:AbortSignal.timeout(15000)
        });
        // Don't log response bodies, query contents or keys.
        if (!res.ok) throw new Error('CMS read HTTP ' + res.status);
        const rows = await res.json();
        if (!Array.isArray(rows)) throw new Error('Invalid CMS query result');
        if (ranged && (!rows.length || res.headers.get('content-range') !== '0-' + (rows.length - 1) + '/' + rows.length)) {
            throw new Error('Empty, incomplete, or uncounted CMS snapshot');
        }
        return rows;
    };
    const rows = await read('games?select='+PUBLIC_FIELDS.join(',')+',sort_order&order=sort_order.asc.nullslast,title.asc,id.asc', true);
    const settings = await read('site_settings?key=eq.highlight&select=value');
    if (settings.length > 1 || (settings.length && !Object.hasOwn(settings[0], 'value'))) throw new Error('Invalid CMS settings response');
    if (rows.some(g => !g || PUBLIC_FIELDS.some(k=>!Object.hasOwn(g,k)) || !Array.isArray(g.screenshots) || !Number.isInteger(g.sort_order))) {
        throw new Error('Incomplete or malformed CMS rows');
    }
    return checkCatalog({maxSort:Math.max(...rows.map(g=>g.sort_order)), games:rows.map(g=>Object.fromEntries(PUBLIC_FIELDS.filter(k=>Object.hasOwn(g,k)).map(k=>[k,g[k]]))),
        ...(settings.length ? {highlight:settings[0].value} : {})});
}
async function mirror(file, cfg, fetcher = fetch) {
    const key = process.env.SUPABASE_SECRET_KEY?.trim();
    if (!key) throw new Error('Catalog mirror unavailable: SUPABASE_SECRET_KEY not configured');
    if (process.env.SUPABASE_URL?.replace(/\/+$/, '') !== cfg.url) throw new Error('Catalog mirror unavailable: CMS URL missing or does not match public site');
    // Never seed from stale git data or modify site_settings. Even on a concurrent
    // insert the DB ignores duplicates, including every admin-edited field.
    const scraped = validateGames(readJson(file));
    const snapshot = await fromCms(cfg, fetcher);
    const existing = new Set(snapshot.games.flatMap(g=>[g.id,g.appId]));
    const rows = scraped.filter(g=>!existing.has(g.id)).map(g=>Object.fromEntries(PUBLIC_FIELDS.map(k=>[k,g[k]])));
    if (rows.length) {
        const firstSort = snapshot.maxSort + 1;
        if (firstSort + rows.length - 1 > 2147483647) throw new Error('No room to append sort order');
        const res = await fetcher(cfg.url+'/rest/v1/games?on_conflict=id', {method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
            headers:{apikey:key,Authorization:'Bearer '+key,'Content-Type':'application/json',Prefer:'resolution=ignore-duplicates,return=minimal'},
            body:JSON.stringify(rows.map((g,i)=>({...g,sort_order:firstSort+i})))});
        if (!res.ok) throw new Error('Catalog mirror HTTP '+res.status);
    }
    summary('Catalog mirror: '+rows.length+' fresh listing(s) submitted insert-only; existing CMS rows and highlight untouched.');
}
async function makeExport({baseline, play, readCms}) {
    checkCatalog(baseline);
    if (play) validateGames(play);
    let cms;
    try {
        cms = await readCms(); checkCatalog(cms);
    }
    catch (err) {
        if (!play) throw new Error('Neither public source supplied a verified catalog; previous file retained. '+err.message);
        return {data:appendOnly(baseline,play), degraded:true, message:'CMS unavailable ('+err.message+'); preserved last-known entries and highlight; appended verified Play discoveries only.'};
    }
    // CMS owns saved order and fields. Unknown extension fields survive. An absent
    // setting (including an RLS-filtered row) is not a confirmed request to erase it.
    const prevById = new Map(baseline.games.map(g=>[g.id,g]));
    const games = cms.games.map(row=>({...prevById.get(row.id), ...row}));
    const current = new Set(games.map(g=>g.id));
    const retained = baseline.games.filter(g=>!current.has(g.id));
    const authoritative = {...baseline, games:[...games,...retained],...(Object.hasOwn(cms,'highlight') ? {highlight:cms.highlight} : {})};
    const data = appendOnly(authoritative,play);
    const pending = data.games.length - authoritative.games.length;
    const reasons = [];
    if (!play) reasons.push('Play discovery unavailable');
    if (retained.length) reasons.push(retained.length+' cached listing(s) absent from CMS retained; removals require review');
    if (pending) reasons.push(pending+' verified new Play listing(s) not mirrored in CMS');
    return {data, degraded:reasons.length > 0, message:'Catalog export: accepted current CMS rows.'+(reasons.length ? ' '+reasons.join('; ')+'.' : '')};
}
async function main() {
    const [mode,file] = process.argv.slice(2);
    if (!file) throw new Error('Supply the per-run discovery scratch path');
    if (mode === 'discover') {
        const rows = await discover();
        fs.writeFileSync(file,JSON.stringify(rows),{flag:'wx'});
        summary('Public Google Play: '+rows.length+' verified Mainra listings.');
    } else if (mode === 'mirror') {
        await mirror(file,publicConfig());
    } else if (mode === 'export') {
        const baseline = readJson(dataFile);
        const play = fs.existsSync(file) ? validateGames(readJson(file)) : null;
        const result = await makeExport({baseline,play,readCms:()=>fromCms(publicConfig())});
        if (!same(baseline,result.data)) writeGamesData(dataFile,result.data);
        summary(result.message + ' '+result.data.games.length+' games.');
        if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT,'degraded='+result.degraded+'\n');
    } else throw new Error('Unknown catalog mode');
}
if (require.main === module) main().catch(err=>{ console.error(err.message); process.exitCode=1; });
module.exports = {publicConfig, playRows, checkCatalog, appendOnly, fromCms, makeExport, mirror};
