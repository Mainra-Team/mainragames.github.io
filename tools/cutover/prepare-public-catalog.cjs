// Generates reviewable SQL; writes nothing unless an explicit stdout redirect is chosen.
'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {validateSnapshot}=require('../../Assets/js/public-catalog');
function seed(data){
 const snapshot=validateSnapshot(data);
 const revision=crypto.createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
 const rows=snapshot.games.map((g,position)=>({revision,position,...g}));
 const h=snapshot.highlight;
 const meta={catalog_id:'mainra',revision,expected_count:rows.length,active:h.active,gameId:h.gameId,lastUpdated:h.lastUpdated,customTitle:h.customTitle,customDescription:h.customDescription,youtubeUrl:h.youtubeUrl,stats_gameplay:h.stats.gameplay,stats_characters:h.stats.characters,stats_worlds:h.stats.worlds};
 return {snapshot,revision,rows,meta};
}
const sqlJSON=value=>{
 const raw=JSON.stringify(value);const tag='$mainra_'+crypto.createHash('sha256').update(raw).digest('hex').slice(0,24)+'$';
 if(raw.includes(tag))throw Error('SQL literal collision');
 return tag+raw+tag+'::jsonb';
};
function makeSql(data){
 const {rows,meta,revision}=seed(data);
 return `-- Candidate-only review artifact. DO NOT run automatic migrations or production restore.
-- Target candidate: kkohnouumrfyurrsgluv; validate target before applying.
-- Revision: ${revision}; approved source: reviewed Assets/data/games-data.json.
-- Separate typed projection. No writes to any restored/historical table and no external functions.
begin;
create table public.site_catalog_games (
  revision text not null check (revision ~ '^[0-9a-f]{64}$'),
  position integer not null unique check (position between 0 and 99),
  id text primary key,
  title text not null check (length(title)>0),
  short_description text not null,
  description text not null,
  image text not null,
  screenshots text[] not null,
  "playLink" text not null,
  category text not null,
  status text not null,
  "releaseDate" date,
  featured boolean not null,
  platform text not null,
  rating double precision check (rating between 0 and 5),
  "appId" text not null unique check ("appId"=id)
);
create table public.site_catalog_highlight (
  catalog_id text primary key check (catalog_id='mainra'),
  revision text not null check (revision ~ '^[0-9a-f]{64}$'),
  expected_count integer not null check (expected_count between 1 and 100),
  active boolean not null,
  "gameId" text references public.site_catalog_games(id),
  "lastUpdated" text not null,
  "customTitle" text not null,
  "customDescription" text not null,
  "youtubeUrl" text not null,
  stats_gameplay text not null,
  stats_characters text not null,
  stats_worlds text not null,
  check (not active or "gameId" is not null)
);
alter table public.site_catalog_games enable row level security;
alter table public.site_catalog_highlight enable row level security;
revoke all on public.site_catalog_games,public.site_catalog_highlight from public,anon,authenticated;
grant select (revision,position,id,title,short_description,description,image,screenshots,"playLink",category,status,"releaseDate",featured,platform,rating,"appId") on public.site_catalog_games to anon,authenticated;
grant select (catalog_id,revision,expected_count,active,"gameId","lastUpdated","customTitle","customDescription","youtubeUrl",stats_gameplay,stats_characters,stats_worlds) on public.site_catalog_highlight to anon,authenticated;
create policy "Public site listing projection read" on public.site_catalog_games for select to anon,authenticated using (true);
create policy "Public site highlight projection read" on public.site_catalog_highlight for select to anon,authenticated using (catalog_id='mainra');
insert into public.site_catalog_games
select * from jsonb_populate_recordset(null::public.site_catalog_games,${sqlJSON(rows)});
insert into public.site_catalog_highlight
select * from jsonb_populate_record(null::public.site_catalog_highlight,${sqlJSON(meta)});
-- Reviewed prior to apply: exact public rows and highlight, without changing admin grants.
commit;
`;
}
if(require.main===module)process.stdout.write(makeSql(JSON.parse(fs.readFileSync(path.resolve(__dirname,'v1-public-seed.json'),'utf8'))));
module.exports={seed,makeSql};
