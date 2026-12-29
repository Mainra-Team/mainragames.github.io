// Scheduled public discovery only. Every previously unseen package requires owner review.
// A historical/unpublished package returning in Play must never silently reappear on the website.
'use strict';
const fs=require('node:fs'),path=require('node:path');
const {validateGames}=require('../game-data-utils');
const {validateSnapshot}=require('../../Assets/js/public-catalog');
const BLOCKED_HISTORICAL=new Set(['com.mainragames.indogamedev']);
function plan(baseline,play){
 const data=validateSnapshot(baseline);
 const published=new Set(data.games.map(g=>g.id.toLowerCase()));
 const held=[], historical=[];
 for(const game of validateGames(play)){
  const id=game.id.toLowerCase();
  if(published.has(id))continue;
  if(BLOCKED_HISTORICAL.has(id)){historical.push(game.id);continue;}
  held.push(game.id);
 }
 return {data,held,historical};
}
if(require.main===module){
 try{
  const scratch=process.argv[2];if(!scratch)throw Error('Discovery scratch path required');
  const file=path.resolve(__dirname,'../../Assets/data/games-data.json');
  const report=plan(JSON.parse(fs.readFileSync(file,'utf8')),JSON.parse(fs.readFileSync(scratch,'utf8')));
  const lines=[
   'Public discovery verified. '+report.data.games.length+' approved listings and highlight remain unchanged.',
   report.held.length?'New listing(s) held for explicit catalog review: '+report.held.join(', '):'No new unapproved listings.',
   report.historical.length?'Historical publication held: '+report.historical.join(', '):'No excluded historical listing discovered.',
   'No catalog file, Supabase table, or private service was changed.'
  ];
  console.log(lines.join('\n'));
  if(process.env.GITHUB_STEP_SUMMARY)fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,lines.map(x=>'- '+x+'\n').join(''));
 }catch(err){console.error('Public discovery validation failed; fallback retained: '+err.message);process.exitCode=1}
}
module.exports={plan};
