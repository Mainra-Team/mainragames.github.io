import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

// Exercises the production mapper. A copy of the mapping logic used to live in
// this file and had silently drifted (no device_name, no app_version_*, no
// thumbs_*_count, no device_metadata, no replySentAt from the API).

const require = createRequire(import.meta.url);
const { mapReview } = require('../sync-playstore-reviews.js');

const rawApiReview = {
  reviewId: 'gp:AOqpTOH_sample_review_id',
  authorName: { displayName: 'سجاد' },
  comments: [
    {
      userComment: {
        text: 'I had fun 😂😂😂😂😂 Okay',
        starRating: 5,
        reviewLanguage: 'fa',
        deviceMetadata: { deviceModel: 'SM-T225' },
        lastModified: { seconds: '1789218780' },
      },
      developerComment: {
        text: 'Sorry about that! We have noted this issue and a fix is coming in the next update. Feel free to reach out at mainragames@gmail.com.',
        lastModified: { seconds: '1789218800' },
      },
    },
  ],
};

test('mapReview keeps the whole review text and the developer reply', () => {
  const mapped = mapReview(rawApiReview, 'com.MainraGames.SquishyJellyMerge');

  assert.equal(mapped.review_id, 'gp:AOqpTOH_sample_review_id');
  assert.equal(mapped.game_id, 'com.MainraGames.SquishyJellyMerge');
  assert.equal(mapped.author_name, 'سجاد');
  assert.equal(mapped.content, 'I had fun 😂😂😂😂😂 Okay');
  assert.equal(mapped.star_rating, 5);
  assert.equal(mapped.lang, 'fa');
  assert.equal(mapped.source, 'playstore');
  assert.equal(mapped.reply_text.includes('mainragames@gmail.com'), true);
});

test('mapReview carries the device, version and thumbs fields the dashboard renders', () => {
  const mapped = mapReview(rawApiReview, 'com.MainraGames.SquishyJellyMerge');

  assert.equal(mapped.device_name, 'SM-T225');
  assert.deepEqual(mapped.device_metadata, { deviceModel: 'SM-T225' });
  assert.equal(mapped.thumbs_up_count, 0);
  assert.equal(mapped.thumbs_down_count, 0);
  assert.equal(mapped.app_version_code, null);
  assert.equal(mapped.app_version_name, null);
});

test('mapReview derives replySentAt from the API timestamp, not from the clock', () => {
  const mapped = mapReview(rawApiReview, 'com.MainraGames.SquishyJellyMerge');

  assert.equal(mapped.replySentAt, new Date(1789218800 * 1000).toISOString());
});

test('mapReview omits reply fields when the developer has not replied', () => {
  const withoutReply = {
    ...rawApiReview,
    comments: [{ userComment: rawApiReview.comments[0].userComment }],
  };

  const mapped = mapReview(withoutReply, 'com.MainraGames.SquishyJellyMerge');

  assert.equal('reply_text' in mapped, false);
  assert.equal('replySentAt' in mapped, false);
});

test('mapReview recognizes separate developer and user comments', () => {
    const published = rawApiReview.comments[0].developerComment;
    const source = { ...rawApiReview, comments: [
        { developerComment: published }, { userComment: rawApiReview.comments[0].userComment }
    ] };
    assert.equal(mapReview(source, 'pkg').reply_text, published.text);
    assert.equal(mapReview(source, 'pkg').content, rawApiReview.comments[0].userComment.text);
});

test('scheduled import preserves all draft fields, reports per-package failure, and never calls Google reply API', async (t) => {
    const { main } = require('../sync-playstore-reviews.js');
    const previousEnv = process.env;
    process.env = {
      SUPABASE_URL: 'https://supabase.example.invalid',
      SUPABASE_SECRET_KEY: 'fixture-key',
      GOOGLE_SERVICE_ACCOUNT_JSON: '{}',
      PLAY_PACKAGE_NAMES: 'com.app.fail,com.app.ok'
    };
    t.after(() => { process.env = previousEnv; });
    const stored = new Map([
      ['draft', {review_id:'draft', reply_text:'unsent draft', reply_timestamp:123}],
      ['edited', {review_id:'edited', reply_text:'edited after send', reply_timestamp:456, replySentAt:'2024-01-01'}],
      ['blank', {review_id:'blank', game_id:'com.app.ok', source:'playstore'}],
    ]);
    const byId = id => ({...rawApiReview, reviewId:id});
    const originalFetch = global.fetch;
    t.after(() => {global.fetch = originalFetch;});
    const googleRequests = [];
    global.fetch = async (uri, options={}) => {
      const u = new URL(uri);
      if (u.hostname === 'androidpublisher.googleapis.com') {
        googleRequests.push(u.pathname);
        assert.equal(options.method || 'GET', 'GET');
        assert.equal(u.searchParams.has('packageName'), false);
        if (u.pathname.includes('/com.app.fail/')) return new Response('fixture denied', {status:403});
        assert.equal(u.pathname, '/androidpublisher/v3/applications/com.app.ok/reviews');
        return Response.json({reviews:[
          byId('draft'),byId('edited'),byId('blank'),byId('new-published'),
          {...byId('no-reply'),comments:[{userComment:rawApiReview.comments[0].userComment}]}
        ]});
      }
      assert.equal(u.hostname, 'supabase.example.invalid');
      assert.equal(u.pathname, '/rest/v1/game_reviews');
      const body=JSON.parse(options.body);
      if (options.method === 'PATCH') {
        for (const key of ['reply_text','reply_timestamp','replySentAt']) assert.equal(u.searchParams.get(key),'is.null');
        const id=u.searchParams.get('review_id').slice(3);
        const row=stored.get(id);
        if (row && !row.reply_text && !row.reply_timestamp && !row.replySentAt) Object.assign(row,body);
      } else {
        assert.equal(options.method,'POST');
        const cols=u.searchParams.get('columns').split(',').sort();
        for (const review of body) {
          assert.deepEqual(Object.keys(review).sort(),cols);
          if (!stored.has(review.review_id)) stored.set(review.review_id,{...review});
          else if (options.headers.Prefer.includes('merge-duplicates')) {
            for (const key of ['reply_text','reply_timestamp','replySentAt']) assert.equal(key in review,false);
            Object.assign(stored.get(review.review_id),review);
          }
        }
      }
      return new Response(null,{status:204});
    };
    const result = await main({accessToken:async () => 'fixture-token'});
    assert.equal(result.exitCode, 1);
    assert.equal(result.attempted, 2);
    assert.equal(result.failed, 1);
    assert.equal(googleRequests.length,2);
    assert.deepEqual([stored.get('draft').reply_text,stored.get('draft').reply_timestamp], ['unsent draft',123]);
    assert.deepEqual([stored.get('edited').reply_text,stored.get('edited').reply_timestamp,stored.get('edited').replySentAt], ['edited after send',456,'2024-01-01']);
    assert.equal(stored.get('blank').reply_text, rawApiReview.comments[0].developerComment.text);
    assert.equal(stored.get('new-published').reply_text, rawApiReview.comments[0].developerComment.text);
    assert.equal(stored.get('no-reply').reply_text, undefined);
});

test('review listing detects invalid/repeated tokens and bounds empty pagination', async (t) => {
  const { listReviews } = require('../sync-playstore-reviews.js');
  const original = global.fetch;
  t.after(() => { global.fetch = original; });
  let calls = 0;
  global.fetch = async () => {
    calls++;
    return Response.json({ tokenPagination:{nextPageToken:'repeated'} });
  };
  await assert.rejects(listReviews('fixture','com.app.test'), /pagination repeated/);
  assert.equal(calls,2);
  calls=0;
  global.fetch=async()=>Response.json({tokenPagination:{nextPageToken:'page-' + (++calls)}});
  await assert.rejects(listReviews('fixture','com.app.test'), /pagination limit/);
  assert.equal(calls,12);
  for (const bad of [null,[],{reviews:null},{reviews:{}},{reviews:[{}]},{tokenPagination:null},{tokenPagination:{nextPageToken:12}}]) {
    global.fetch=async()=>Response.json(bad);
    await assert.rejects(listReviews('fixture','com.app.test'), /Invalid/);
  }
  global.fetch=async()=>Response.json({});
  assert.deepEqual(await listReviews('fixture','com.app.test'),[]);
  calls=0;
  global.fetch=async()=>Response.json({reviews:Array.from({length:50},(_,i)=>({reviewId:'review-'+calls+'-'+i})),tokenPagination:{nextPageToken:'page-'+(++calls)}});
  assert.equal((await listReviews('fixture','com.app.test')).length,150);
  assert.equal(calls,3);
});
