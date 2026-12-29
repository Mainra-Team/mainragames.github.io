import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Security invariants that must hold across Edge Functions and migrations.
// These are structural regression gates: they fail if a previously fixed
// hole is reintroduced (see AUDIT-mainragames-2026-09-14.md).

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');
const src = (rel) => readFileSync(path.join(repo, rel), 'utf8');
const exists = (rel) => existsSync(path.join(repo, rel));

const HARDENING_MIGRATION = 'supabase/migrations/0025_harden_review_queue_and_contact.sql';

test('retired review worker is inert for all callers, including former trusted cron/admin', async () => {
  const fn = src('supabase/functions/process-review-queue/index.ts');
  const { runInNewContext } = await import('node:vm');
  let handler;
  const deny = () => { throw new Error('Retired worker must never access credentials, network, or database'); };
  runInNewContext(fn.replace('(req: Request)', '(req)'), {
    Deno: { serve: h => { handler = h; }, env: { get: deny } },
    fetch: deny, Response,
  });
  for (const method of ['GET', 'POST', 'DELETE']) {
    const res = handler(new Request('https://example.invalid', {
      method, headers: { Authorization: 'Bearer admin', 'x-worker-secret': 'old-secret' }
    }));
    assert.equal(res.status, 410);
    assert.equal((await res.json()).processed, 0);
  }
  assert.equal(handler(new Request('https://example.invalid', {method:'OPTIONS'})).status, 204);
});

test('review import does not publish; only explicit authenticated single-review action can publish', () => {
  const node = src('tools/sync-playstore-reviews.js');
  const edge = src('supabase/functions/sync-reviews/index.ts');
  assert.doesNotMatch(node, /reviews\/.*:reply|const pending = /);
  assert.equal((edge.match(/:reply/g) || []).length, 1);
  assert.ok(edge.indexOf('await requireAdmin(req)') < edge.indexOf('if (body.action === "reply")'));
  assert.ok(edge.indexOf('if (body.action === "reply")') < edge.indexOf(':reply'));
  assert.match(edge, /posted: 0/);
  assert.match(edge, /\.is\("reply_timestamp", null\)/);
  assert.match(edge, /ignoreDuplicates: true/);
});

test('retirement migration disables only the former automation and preserves its queued records', () => {
  const sql = src('supabase/migrations/0026_retire_automatic_review_publication.sql');
  assert.match(sql, /DROP TRIGGER IF EXISTS trg_enqueue_5star_review ON public\.game_reviews/);
  assert.match(sql, /WHERE jobname = 'process-5star-reviews-queue'/);
  assert.match(sql, /AND command = 'SELECT public\.trigger_process_review_queue\(\);'/);
  assert.doesNotMatch(sql, /pgmq\.(delete|archive|purge|drop_queue)|TRUNCATE|DELETE FROM/i);
});

test('the Gemini key listing never spreads the raw key into the response', () => {
  const fn = src('supabase/functions/ai-social-assistant/index.ts');

  assert.doesNotMatch(
    fn,
    /\.\.\.k,\s*\n\s*keyMasked/,
    'spreading ...k leaks the unmasked key to the browser',
  );
  assert.match(fn, /function maskKeyForClient/, 'a single explicit-field helper must build the client payload');
  // `map(maskKeyForClient)` passes the reference, so count bare identifiers:
  // 1 declaration + one use in each key-returning action.
  const uses = fn.match(/maskKeyForClient/g) || [];
  assert.ok(uses.length >= 4, `maskKeyForClient must be used by every key-returning action (found ${uses.length})`);
});

test('verify-purchase fails closed when IAP_VERIFY_SECRET is not configured', () => {
  const fn = src('supabase/functions/verify-purchase/index.ts');

  assert.match(fn, /IAP_VERIFY_SECRET/);
  assert.match(fn, /if \(!configuredSecret\)/, 'missing secret must reject the request, not skip the check');
  assert.match(fn, /timingSafeEqual/, 'secret comparison must be constant-time');
});

test('verify-purchase does not silently drop a failed write and short-circuits replays', () => {
  const fn = src('supabase/functions/verify-purchase/index.ts');

  assert.match(fn, /const \{ error: (upsertErr|writeErr|insErr) \}/, 'the DB write result must be checked');
  assert.match(fn, /alreadyVerified/, 'an already-VALID purchase token must be answered without re-hitting Google');
});

test('migration 0025 revokes EXECUTE on the pgmq helpers from anon and pins search_path', () => {
  assert.ok(exists(HARDENING_MIGRATION), `${HARDENING_MIGRATION} must exist`);
  const sql = src(HARDENING_MIGRATION);

  for (const fnName of [
    'public.read_review_queue(integer, integer)',
    'public.archive_review_queue(bigint)',
    'public.delete_review_queue(bigint)',
    'public.trigger_process_review_queue()',
  ]) {
    assert.ok(
      sql.includes(`revoke execute on function ${fnName}`),
      `must revoke EXECUTE on ${fnName}`,
    );
    assert.ok(
      sql.includes(`grant execute on function ${fnName} to service_role`),
      `must re-grant EXECUTE on ${fnName} to service_role only`,
    );
  }

  assert.match(sql, /alter function public\.read_review_queue\(integer, integer\) set search_path = ''/);
  assert.match(sql, /alter function public\.enqueue_5star_review_for_reply\(\) set search_path = ''/);
});

test('the pg_net trigger authenticates itself to the worker', () => {
  const sql = src(HARDENING_MIGRATION);

  assert.match(sql, /x-worker-secret/, 'trigger must send the shared secret header');
  assert.match(sql, /review_queue_secret/, 'secret must live in site_settings so DB and function agree');
  assert.match(sql, /site_settings public read/, 'the public read policy must be re-issued to hide the secret');
});

test('the public contact form is rate-limited and cannot backdate itself', () => {
  const sql = src(HARDENING_MIGRATION);

  assert.match(sql, /before insert on public\.contact_messages/, 'a BEFORE INSERT guard is required');
  assert.match(sql, /new\.created_at := now\(\)/, 'created_at must be assigned server-side');
  assert.match(sql, /interval '1 hour'/, 'a per-email hourly cap is required');
});

test('sync-reviews rejects malformed, unknown, and non-POST requests before auth/client/network', async () => {
  const edge = src('supabase/functions/sync-reviews/index.ts');
  const start = edge.indexOf('Deno.serve(async (req: Request) => {');
  const end = edge.indexOf('  const { admin, message } = await requireAdmin(req);',start);
  assert.ok(start >= 0 && end > start);
  const { runInNewContext } = await import('node:vm');
  let handler;
  // Run production pre-auth handler body, replacing only the auth boundary
  // with a sentinel: valid dashboard requests may reach it, invalid ones may not.
  runInNewContext(edge.slice(start,end).replace('(req: Request)','(req)') +
    'return json(418, { message: "auth boundary" }); });', {
      Deno: { serve: h => { handler=h; } }, Response, CORS_HEADERS:{},
      json: (status,obj) => Response.json(obj,{status}),
    });
  for (const [method,body,expected] of [
    ['GET',undefined,405], ['PUT','{}',405],
    ['OPTIONS',undefined,200], ['POST',undefined,400], ['POST','{',400],
    ['POST','null',400], ['POST','[]',400], ['POST','{"action":"postPending"}',400],
    ['POST','{"action":null}',400], ['POST','{"appId":22}',400],
    ['POST','{"appId":"../review"}',400],
    ['POST','{"action":"reply","appId":"com.app.test","reviewId":"abc","replyText":""}',400],
    ['POST','{}',418], ['POST','{"appId":"com.app.test"}',418],
    ['POST','{"action":"import"}',418],
    ['POST','{"action":"reply","appId":"com.app.test","reviewId":"abc","replyText":"Reviewed draft"}',418],
  ]) {
    const res=await handler(new Request('https://example.invalid',{method,body}));
    assert.equal(res.status,expected,method+' '+body);
  }
});

test('Edge API listing rejects repeated tokens and malformed payload without reading response errors', async () => {
  const edge = src('supabase/functions/sync-reviews/index.ts');
  const start=edge.indexOf('async function listApiReviews(');
  const end=edge.indexOf('async function listScrapedReviews(',start);
  assert.ok(start>=0 && end>start);
  const { runInNewContext }=await import('node:vm');
  let calls=0;
  let reply=()=>({tokenPagination:{nextPageToken:'same'}});
  const ctx={API:'https://example.invalid',URLSearchParams,fetch:async()=>{calls++;return Response.json(reply());}};
  const list=runInNewContext(edge.slice(start,end).replace('token: string','token').replace('packageName: string','packageName').replace('const out: any[]','const out')+'; listApiReviews',ctx);
  await assert.rejects(list('fixture','com.app.test'),/pagination repeated/);
  assert.equal(calls,2);
  calls=0;
  reply=()=>({tokenPagination:{nextPageToken:'page-'+calls}});
  await assert.rejects(list('fixture','com.app.test'),/pagination limit/);
  assert.equal(calls,12);
  reply=()=>({reviews:[{}]});
  await assert.rejects(list('fixture','com.app.test'),/Invalid review identity/);
  reply=()=>({});
  assert.equal((await list('fixture','com.app.test')).length,0);
});
