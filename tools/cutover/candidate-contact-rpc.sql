-- Candidate-only review plan for kkohnouumrfyurrsgluv. DO NOT apply automatically.
-- Historical contact_messages and all existing candidate admin read policies remain unchanged.
-- Intentional anonymous write boundary: one bounded RPC; no direct anonymous table access.
begin;
-- Check the expected candidate safety boundary. Do not "repair" unrelated grants or policies.
do $preflight$
begin
  if not (select relrowsecurity from pg_catalog.pg_class where oid='public.contact_messages'::regclass)
     or pg_catalog.has_table_privilege('anon','public.contact_messages','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER')
     or pg_catalog.has_any_column_privilege('anon','public.contact_messages','SELECT,INSERT,UPDATE')
     or pg_catalog.has_table_privilege('authenticated','public.contact_messages','INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER')
     or pg_catalog.has_any_column_privilege('authenticated','public.contact_messages','INSERT,UPDATE')
     or exists (select 1 from pg_catalog.pg_trigger where tgrelid='public.contact_messages'::regclass and not tgisinternal and tgenabled<>'D')
     or exists (select 1 from pg_catalog.pg_rewrite where ev_class='public.contact_messages'::regclass and rulename<>'_RETURN')
  then raise exception 'Candidate contact boundary no longer matches reviewed state'; end if;
end
$preflight$;
-- Fail rather than replace existing objects if this exact staged plan has been applied previously.
create table mainra_private.site_contact_receipts_v1 (
  submission_id uuid primary key,
  message_id uuid not null unique references public.contact_messages(id) on delete cascade,
  accepted_at timestamptz not null
);
alter table mainra_private.site_contact_receipts_v1 enable row level security;
revoke all on mainra_private.site_contact_receipts_v1 from public,anon,authenticated,service_role;
create index site_contact_receipts_v1_accepted_idx on mainra_private.site_contact_receipts_v1 (accepted_at);

create function public.submit_site_contact_v1(
  p_submission_id uuid,
  p_name text,
  p_email text,
  p_subject text,
  p_message text,
  p_website_hp text
) returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $contact$
declare
  v_name text;
  v_email text;
  v_subject text;
  v_message text;
  v_now timestamptz;
  v_existing record;
  v_id uuid;
  v_hour integer;
  v_day integer;
  v_email_hour integer;
begin
  -- Strict raw byte limits before normalisation; text limits again on stored values.
  if p_submission_id is null
     or p_submission_id::text !~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     or p_name is null or p_email is null or p_subject is null or p_message is null or p_website_hp is null
     or pg_catalog.octet_length(p_name)>400 or pg_catalog.octet_length(p_email)>120
     or pg_catalog.octet_length(p_subject)>800 or pg_catalog.octet_length(p_message)>12000
     or pg_catalog.octet_length(p_website_hp)>256
     or pg_catalog.btrim(p_website_hp) <> ''
  then return pg_catalog.jsonb_build_object('status','invalid'); end if;

  v_name := pg_catalog.btrim(p_name);
  v_email := pg_catalog.btrim(p_email);
  v_subject := pg_catalog.btrim(p_subject);
  v_message := pg_catalog.btrim(pg_catalog.replace(pg_catalog.replace(p_message,E'\r\n',E'\n'),E'\r',E'\n'), E' \n\t');

  if pg_catalog.char_length(v_name) not between 1 and 100
     or pg_catalog.char_length(v_email) not between 5 and 120
     or pg_catalog.char_length(v_subject)>200
     or pg_catalog.char_length(v_message) not between 1 and 3000
     or v_name ~ '[[:cntrl:]]' or v_email ~ '[[:cntrl:]]' or v_subject ~ '[[:cntrl:]]'
     or pg_catalog.translate(v_message,E'\n\t','') ~ '[[:cntrl:]]'
     or v_email !~ '^[A-Za-z0-9._%+-]+@[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$'
     or v_email like '%..%'
  then return pg_catalog.jsonb_build_object('status','invalid'); end if;

  -- The volatile RPC uses fresh statement snapshots under PostgREST's normal
  -- READ COMMITTED isolation. Refuse unsupported stale-snapshot isolation modes.
  if pg_catalog.current_setting('transaction_isolation') <> 'read committed'
  then return pg_catalog.jsonb_build_object('status','unavailable'); end if;

  -- Serialize all acceptors using a private, application-reserved lock key.
  -- Try rather than wait so a flood cannot queue unlimited blocked DB workers.
  if not pg_catalog.pg_try_advisory_xact_lock(41072,82612)
  then return pg_catalog.jsonb_build_object('status','busy'); end if;
  v_now := pg_catalog.clock_timestamp();

  -- A successful earlier request is acknowledged only for the exact same normalised payload.
  -- The private random-receipt mapping prevents probing historical contact message IDs.
  select c.name,c.email,c.subject,c.message into v_existing
    from mainra_private.site_contact_receipts_v1 r
    join public.contact_messages c on c.id=r.message_id
    where r.submission_id=p_submission_id;
  if found then
    if v_existing.name=v_name and v_existing.email=v_email and v_existing.subject is not distinct from v_subject and v_existing.message=v_message
    then return pg_catalog.jsonb_build_object('status','accepted'); end if;
    return pg_catalog.jsonb_build_object('status','retry_conflict');
  end if;

  -- Real accepted-message global and per-normalized-email sliding windows.
  select
    count(*) filter (where r.accepted_at >= v_now-interval '1 hour'),
    count(*),
    count(*) filter (where r.accepted_at >= v_now-interval '1 hour' and pg_catalog.lower(c.email)=pg_catalog.lower(v_email))
    into v_hour,v_day,v_email_hour
    from mainra_private.site_contact_receipts_v1 r
    join public.contact_messages c on c.id=r.message_id
    where r.accepted_at >= v_now-interval '24 hours';
  if v_email_hour>=5 or v_hour>=30 or v_day>=100 then
    return pg_catalog.jsonb_build_object('status','rate_limited');
  end if;
  -- Bounded retained storage including existing historical rows; no deleting old messages.
  if (select count(*) from public.contact_messages)>=2000 then
    return pg_catalog.jsonb_build_object('status','unavailable');
  end if;

  -- Acquire the normal INSERT table lock before inspecting triggers/rules, so
  -- concurrent trigger DDL cannot sneak in between the check and the INSERT.
  lock table public.contact_messages, mainra_private.site_contact_receipts_v1 in row exclusive mode nowait;
  -- Any later enabled user trigger or rewrite rule is outside this reviewed contract.
  -- Hold submissions rather than risk old/outbound side effects.
  if exists (select 1 from pg_catalog.pg_trigger where tgrelid in ('public.contact_messages'::regclass,'mainra_private.site_contact_receipts_v1'::regclass) and not tgisinternal and tgenabled<>'D')
     or exists (select 1 from pg_catalog.pg_rewrite where ev_class in ('public.contact_messages'::regclass,'mainra_private.site_contact_receipts_v1'::regclass) and rulename<>'_RETURN')
  then return pg_catalog.jsonb_build_object('status','unavailable'); end if;

  v_id := pg_catalog.gen_random_uuid();
  insert into public.contact_messages(id,name,email,subject,message,status,reply_notes,created_at,updated_at)
    values(v_id,v_name,v_email,v_subject,v_message,'unread',null,v_now,v_now);
  insert into mainra_private.site_contact_receipts_v1(submission_id,message_id,accepted_at)
    values(p_submission_id,v_id,v_now);
  return pg_catalog.jsonb_build_object('status','accepted');
exception when others then
  -- PL/pgSQL exception subtransaction rolls back both inserts. Never reveal email,
  -- raw exception, message ID, existing receipt details or internal database metadata.
  return pg_catalog.jsonb_build_object('status','unavailable');
end
$contact$;

revoke all on function public.submit_site_contact_v1(uuid,text,text,text,text,text) from public,anon,authenticated,service_role;
grant execute on function public.submit_site_contact_v1(uuid,text,text,text,text,text) to anon;
-- Existing contact table direct grants remain restricted: verify no anon INSERT/SELECT.
-- Keep existing authenticated SELECT policy and all other candidate policies intact.
commit;
