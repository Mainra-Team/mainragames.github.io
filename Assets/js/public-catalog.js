/* Shared strict public projection decoder. Does not read historical tables. */
(function(root,factory){const api=factory();if(typeof module==='object'&&module.exports)module.exports=api;else root.MainraPublicCatalog=api;})(typeof globalThis==='object'?globalThis:this,function(){
'use strict';
const GAME_FIELDS=['id','title','short_description','description','image','screenshots','playLink','category','status','releaseDate','featured','platform','rating','appId'];
const GAME_COLUMNS=['revision','position',...GAME_FIELDS].join(',');
const META_COLUMNS='catalog_id,revision,expected_count,active,gameId,lastUpdated,customTitle,customDescription,youtubeUrl,stats_gameplay,stats_characters,stats_worlds';
const CANDIDATE='https://kkohnouumrfyurrsgluv.supabase.co';
const GAME_TABLE='site_catalog_games',META_TABLE='site_catalog_highlight';
function bad(message){throw Error('Public catalog rejected: '+message)}
function text(x){return typeof x==='string'}
function https(x,hosts){try{const u=new URL(x);return u.protocol==='https:'&&!u.username&&!u.password&&hosts.includes(u.hostname)&&(!u.port||u.port==='443')?u:null}catch{return null}}
function game(g){
 if(!g||typeof g!=='object'||!GAME_FIELDS.every(k=>Object.hasOwn(g,k)))bad('incomplete game fields');
 if(!/^[A-Za-z][\w]*(\.[A-Za-z][\w]*)+$/.test(g.id)||g.appId!==g.id||!text(g.title)||!g.title.trim())bad('invalid game identity');
 for(const k of ['short_description','description','image','category','status','platform'])if(!text(g[k]))bad('invalid public text field');
 const link=https(g.playLink,['play.google.com']);
 if(!link||link.pathname!=='/store/apps/details'||link.searchParams.get('id')!==g.appId)bad('invalid Play listing link');
 if(g.image!==''&&!https(g.image,['play-lh.googleusercontent.com']))bad('invalid icon host');
 if(!Array.isArray(g.screenshots)||g.screenshots.some(s=>!https(s,['play-lh.googleusercontent.com'])))bad('invalid screenshot host');
 if(g.releaseDate!==null&&(!text(g.releaseDate)||!/^\d{4}-\d{2}-\d{2}$/.test(g.releaseDate)||Number.isNaN(Date.parse(g.releaseDate))))bad('invalid releaseDate');
 if(typeof g.featured!=='boolean'||g.rating!==null&&(!Number.isFinite(g.rating)||g.rating<0||g.rating>5))bad('invalid public metadata');
 return Object.fromEntries(GAME_FIELDS.map(k=>[k,g[k]]));
}
function cleanHighlight(h,ids){
 if(!h||typeof h!=='object'||typeof h.active!=='boolean')bad('invalid highlight');
 if(h.active && (!text(h.gameId)||!ids.has(h.gameId)))bad('highlight refers to absent game');
 if(h.gameId!==null&&!ids.has(h.gameId))bad('invalid highlight game id');
 for(const k of ['lastUpdated','customTitle','customDescription','youtubeUrl'])if(!text(h[k]))bad('invalid highlight text');
 if(!Number.isFinite(Date.parse(h.lastUpdated)))bad('invalid highlight date');
 if(h.youtubeUrl&&!https(h.youtubeUrl,['youtube.com','www.youtube.com','youtu.be']))bad('unsafe trailer link');
 if(!h.stats||!['gameplay','characters','worlds'].every(k=>text(h.stats[k])))bad('invalid highlight stats');
 return {active:h.active,gameId:h.gameId,lastUpdated:h.lastUpdated,customTitle:h.customTitle,customDescription:h.customDescription,youtubeUrl:h.youtubeUrl,stats:{gameplay:h.stats.gameplay,characters:h.stats.characters,worlds:h.stats.worlds}};
}
function validateSnapshot(data){
 if(!data||!Array.isArray(data.games)||data.games.length<1||data.games.length>100)bad('invalid game count');
 const games=data.games.map(game),ids=new Set(games.map(x=>x.id));
 if(ids.size!==games.length)bad('duplicate game');
 return {games,highlight:cleanHighlight(data.highlight,ids)};
}
function decodeProjection(rows,meta,count){
 if(!meta||meta.catalog_id!=='mainra'||!text(meta.revision)||!/^([a-f0-9]{64})$/.test(meta.revision)||!Number.isSafeInteger(meta.expected_count)||meta.expected_count<1||meta.expected_count>100)bad('missing or malformed catalog metadata');
 if(!Array.isArray(rows)||rows.length!==meta.expected_count||count!==meta.expected_count)bad('partial catalog');
 const ordered=[...rows].sort((a,b)=>a.position-b.position);
 if(ordered.some((r,i)=>r.revision!==meta.revision||r.position!==i))bad('mixed catalog revisions or positions');
 return validateSnapshot({games:ordered,highlight:{active:meta.active,gameId:meta.gameId,lastUpdated:meta.lastUpdated,customTitle:meta.customTitle,customDescription:meta.customDescription,youtubeUrl:meta.youtubeUrl,stats:{gameplay:meta.stats_gameplay,characters:meta.stats_characters,worlds:meta.stats_worlds}}});
}
function enabled(config){
 return config?.url===CANDIDATE && config?.mode==='candidate-public-v1' && typeof config?.key==='string'&&/^sb_publishable_[A-Za-z0-9_-]+$/.test(config.key);
}
async function loadProjection(config,signal,fetcher=fetch){
 if(!enabled(config))bad('candidate projection held');
 const read=async(table,params,range=false)=>{
  // Exact two public typed projection tables; never auth/session, history or private rows.
  const url=CANDIDATE+'/rest/v1/'+table+'?'+new URLSearchParams(params);
  const response=await fetcher(url,{method:'GET',headers:{apikey:config.key,Accept:'application/json',...(range?{Prefer:'count=exact'}:{})},credentials:'omit',redirect:'error',cache:'no-store',referrerPolicy:'no-referrer',signal});
  if(!response.ok)bad('remote projection unavailable');
  const rows=await response.json();
  if(!Array.isArray(rows))bad('invalid projection response');
  if(!range)return {rows};
  const contentRange=response.headers.get('content-range')||'';
  const m=/^0-([0-9]+)\/([0-9]+)$/.exec(contentRange);
  if(!m||Number(m[1])+1!==rows.length||Number(m[2])!==rows.length)bad('partial or uncounted projection');
  return {rows,count:Number(m[2])};
 };
 const [games,meta]=await Promise.all([
   read(GAME_TABLE,{select:GAME_COLUMNS,order:'position.asc',limit:'101'},true),
   read(META_TABLE,{select:META_COLUMNS,catalog_id:'eq.mainra',limit:'2'})
 ]);
 if(meta.rows.length!==1)bad('missing public meta row');
 return decodeProjection(games.rows,meta.rows[0],games.count);
}
function chooseSnapshot(fallback,projection){
 // No publishing without a separate reviewed writer; a coherent older projection can
 // never override new/reordered/removed packages or metadata in deployed static JSON.
 if(!fallback)return null;
 const authoritative=validateSnapshot(fallback);
 if(!projection)return authoritative;
 try{const candidate=validateSnapshot(projection);return JSON.stringify(candidate)===JSON.stringify(authoritative)?candidate:authoritative;}catch{return authoritative;}
}
return {chooseSnapshot,enabled,CANDIDATE,GAME_FIELDS,GAME_COLUMNS,META_COLUMNS,GAME_TABLE,META_TABLE,validateSnapshot,decodeProjection,loadProjection};
});
