// Optional actual PostgreSQL WASM verification. No remote credentials or database requests.
// Use a pinned local @electric-sql/pglite package and MAINRA_PGLITE_MODULE absolute dist/index.js path.
import fs from 'node:fs';import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';import {pathToFileURL} from 'node:url';
if(!process.env.MAINRA_PGLITE_MODULE)throw Error('Set MAINRA_PGLITE_MODULE to the pinned local PGlite entry');
const {PGlite}=await import(pathToFileURL(process.env.MAINRA_PGLITE_MODULE).href);
const db=new PGlite();const q=(sql,args=[])=>db.query(sql,args);const exec=sql=>db.exec(sql);
try{
await exec(`create role anon;create role authenticated;create role service_role;create schema mainra_private;
create table public.contact_messages(id uuid primary key default gen_random_uuid(),name text not null,email text not null,subject text,message text not null,status text default 'unread',reply_notes text,created_at timestamptz default now(),updated_at timestamptz default now());
alter table public.contact_messages enable row level security;
grant select on public.contact_messages to authenticated;
create policy "candidate admin read" on public.contact_messages for select to authenticated using (true);
insert into public.contact_messages(name,email,subject,message,status,reply_notes) values('Historical','historic@example.test','Original','Preserve me','read','fixture private');`);
const old=(await q('select * from public.contact_messages')).rows;
const oldPolicy=(await q("select policyname,roles,cmd,qual from pg_policies where tablename='contact_messages'")).rows;
await exec(fs.readFileSync(new URL('./candidate-contact-rpc.sql',import.meta.url),'utf8'));
const base=['Fixture User','fixture@example.test','Subject','Hello\nMainra',''];
const send=async (id,fields=base)=>{await exec('set role anon');try{return (await q('select public.submit_site_contact_v1($1::uuid,$2,$3,$4,$5,$6) as result',[id,...fields])).rows[0].result.status;}finally{await exec('reset role')}};
// Unsupported stale-snapshot isolation is fail-closed.
await exec('begin isolation level repeatable read; set local role anon;');
try { assert.equal((await q('select public.submit_site_contact_v1($1::uuid,$2,$3,$4,$5,$6) as result',[randomUUID(),...base])).rows[0].result.status,'unavailable'); } finally { await exec('rollback'); }
let id=randomUUID();assert.equal(await send(id),'accepted');assert.equal(await send(id),'accepted');assert.equal(await send(id,[...base.slice(0,3),'Changed','']),'retry_conflict');
for(const v of [
 ['','fixture@example.test','', 'Hello',''],
 ['A'.repeat(101),'fixture@example.test','', 'Hello',''],
 ['A','not-email','', 'Hello',''],
 ['A','invalid..email@example.test','', 'Hello',''],
 ['A','fixture@example.test','A'.repeat(201),'Hello',''],
 ['A','fixture@example.test','', 'A'.repeat(3001),''],
 ['A','fixture@example.test','', 'Hello','honeypot'],
 ['A\u0001','fixture@example.test','', 'Hello',''],
 ['A','fixture@example.test','', '\n\t ',''],
 ['A','fixture@example.test','', 'Hello\u0007','']
])assert.equal(await send(randomUUID(),v),'invalid');
let rows=(await q('select * from public.contact_messages order by created_at')).rows;assert.equal(rows.length,2);assert.deepEqual(rows[0],old[0]);assert.equal(rows[1].status,'unread');assert.equal(rows[1].reply_notes,null);assert.equal(rows[1].message,'Hello\nMainra');
for(let n=0;n<4;n++)assert.equal(await send(randomUUID(),['Fixture User','FIXTURE@example.test','', 'Message '+n,'']),'accepted');
assert.equal(await send(randomUUID(),base),'rate_limited');
await exec('set role anon');try {
 for(const sql of ["select * from public.contact_messages","insert into public.contact_messages(name,email,message) values ('Bad','bad@example.test','Bad')","select * from mainra_private.site_contact_receipts_v1","update public.contact_messages set status='read'"])await assert.rejects(q(sql),/permission denied/);
}finally{await exec('reset role');}
await exec('set role authenticated');try{await assert.rejects(q('select public.submit_site_contact_v1($1::uuid,$2,$3,$4,$5,$6)',[randomUUID(),...base]),/permission denied/);}finally{await exec('reset role')}
for(let i=0;i<25;i++)assert.equal(await send(randomUUID(),['Unique','unique'+i+'@example.test','', 'Hello','']),'accepted');
assert.equal(await send(randomUUID(),['Unique','later@example.test','','Hello','']),'rate_limited');
await exec("update mainra_private.site_contact_receipts_v1 set accepted_at=now()-interval '2 hours';");
for(let i=0;i<70;i++){
 let mid=randomUUID();await q('insert into public.contact_messages(id,name,email,subject,message,status) values ($1,$2,$3,$4,$5,$6)',[mid,'Older','older'+i+'@example.test','','Fixture','unread']);await q("insert into mainra_private.site_contact_receipts_v1 values ($1,$2,now()-interval '3 hours')",[randomUUID(),mid]);}
assert.equal(await send(randomUUID(),['Unique','newday@example.test','','Hello','']),'rate_limited');
await exec("update mainra_private.site_contact_receipts_v1 set accepted_at=now()-interval '2 days';");
await exec("insert into public.contact_messages(name,email,subject,message,status) select 'Capped','cap@example.test','','Fixture','unread' from generate_series(1,1899);");
assert.equal((await q('select count(*)::int n from public.contact_messages')).rows[0].n,2000);
assert.equal(await send(randomUUID(),['Unique','cap-limit@example.test','','Hello','']),'unavailable');
assert.equal(await send(id),'accepted');
await exec("delete from public.contact_messages where name='Capped'; create function public.test_unexpected_trigger() returns trigger language plpgsql as 'begin return new; end'; create trigger unexpected_contact_action before insert on public.contact_messages for each row execute function public.test_unexpected_trigger();");
assert.equal(await send(randomUUID(),['Fixture','new@example.test','','No trigger call','']),'unavailable');
await exec("drop trigger unexpected_contact_action on public.contact_messages; create trigger unexpected_receipt_action before insert on mainra_private.site_contact_receipts_v1 for each row execute function public.test_unexpected_trigger();");
assert.equal(await send(randomUUID(),['Fixture','new@example.test','','No receipt trigger call','']),'unavailable');
await exec("drop trigger unexpected_receipt_action on mainra_private.site_contact_receipts_v1; drop function public.test_unexpected_trigger();");
assert.equal(Number((await q("select count(*) as n from public.contact_messages where name='Historical' and reply_notes='fixture private'")).rows[0].n),1);
assert.deepEqual((await q("select policyname,roles,cmd,qual from pg_policies where tablename='contact_messages'")).rows,oldPolicy);
console.log('PGlite contact RPC PASS: exact idempotency, conflicting receipt, 10 invalid cases, case-normalized per-email limit, global rolling/hour/day/cap, direct privileges denied, existing contact and policy intact.');
}finally{await db.close();}
