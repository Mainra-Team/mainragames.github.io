import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { generateKeyPairSync } from 'node:crypto';

const req = createRequire(import.meta.url);
const { assertGamePatch, readGooglePages, createSyncTally, safeFailure, parseServiceAccount } = req('../http-utils');
const iap = req('../sync-playstore-inappproducts');
const voided = req('../sync-playstore-voided-purchases');
const vitals = req('../sync-playstore-vitals');
const tracks = req('../sync-playstore-tracks');
const listings = req('../sync-playstore-listings');
const conversions = req('../sync-playstore-conversions');

function reply(body, status = 200) {
    return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
}

const pk = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey;
async function fixture(packages, mock, run) {
    const old = global.fetch, exitCode = process.exitCode;
    const settings = {
        SUPABASE_URL: 'https://example.invalid', SUPABASE_SECRET_KEY: 'fixture',
        GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: 'fixture@example.invalid', private_key: pk }),
        PLAY_PACKAGE_NAMES: packages
    };
    const previous = Object.fromEntries(Object.keys(settings).map(k => [k, process.env[k]]));
    Object.assign(process.env, settings);
    process.exitCode = 0;
    global.fetch = async (url, opts = {}) => {
        if (String(url) === 'https://oauth2.googleapis.com/token') return reply({ access_token: 'mock-token' });
        return mock(String(url), opts);
    };
    try { await run(); return process.exitCode; }
    finally {
        global.fetch = old; process.exitCode = exitCode;
        for (const [k,v] of Object.entries(previous)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
}

test('all skipped/no packages is a non-green tally', () => {
    assert.equal(createSyncTally('test', () => {}).finish().exitCode, 1);
});

test('PATCH on a missing game or failed write cannot report success', async () => {
    await assert.rejects(assertGamePatch(reply([]), 'com.sample.app'), /exactly/);
    await assert.rejects(assertGamePatch(reply({ error: 'fail' }, 500), 'com.sample.app'), /HTTP 500/);
    await assertGamePatch(reply([{ id: 'com.sample.app' }]), 'com.sample.app');
});

test('IAP and voided purchases exhaust pagination before any DB write', async () => {
    const cases = [
        [iap.fetchInAppProducts, 'inappproduct', [{ sku: 'a' }, { sku: 'b' }]],
        [voided.fetchVoidedPurchases, 'voidedPurchases', [{ orderId: 'a', purchaseToken: 'fixture' }, { orderId: 'b', purchaseToken: 'fixture' }]]
    ];
    for (const [fetchList, key, items] of cases) {
        let calls = 0;
        await fixture('com.sample.app', async url => {
            calls++;
            const token = new URL(url).searchParams.get('token');
            return token ? reply({ [key]: [items[1]] }) : reply({ [key]: [items[0]], tokenPagination: { nextPageToken: 'next' } });
        }, async () => assert.equal((await fetchList('fixture', 'com.sample.app')).length, 2));
        assert.equal(calls, 2);
    }
});

test('pagination rejects malformed payloads and repeated continuations', async () => {
    const url = 'https://example.invalid/feed';
    await fixture('com.sample.app', async () => reply({ unexpected: 'value' }),
        async () => assert.rejects(readGooglePages(url, 'fixture', 'items', 'test'), /malformed/));
    await fixture('com.sample.app', async () => reply({ items: [], tokenPagination: { nextPageToken: 'loop' } }),
        async () => assert.rejects(readGooglePages(url, 'fixture', 'items', 'test'), /pagination/));
});

test('IAP upsert failure still allows next package to sync; final exit is failed', async () => {
    const seen = [];
    const code = await fixture('com.sample.one,com.sample.two', async (url, opts) => {
        if (url.includes('/inappproducts?')) return reply({ inappproduct: [{ sku: 'sample' }] });
        if (url.endsWith('/game_inapp_products')) {
            const data = JSON.parse(opts.body); seen.push(data[0].game_id);
            return data[0].game_id.endsWith('one') ? reply({ message: 'fixture' }, 403) : reply(null, 201);
        }
        throw new Error('unexpected request');
    }, iap.main);
    assert.deepEqual(seen, ['com.sample.one','com.sample.two']);
    assert.equal(code, 1);
});

test('voided purchases failed second page performs no DB writes', async () => {
    let dbWrites = 0;
    const code = await fixture('com.sample.app', async (url) => {
        if (url.startsWith('https://example.invalid')) dbWrites++;
        assert.match(url, /voidedpurchases/);
        return new URL(url).searchParams.has('token') ? reply({}, 503) :
            reply({ voidedPurchases: [{ orderId: 'a', purchaseToken: 'fixture' }], tokenPagination: { nextPageToken: 'later' } });
    }, voided.main);
    assert.equal(dbWrites, 0);
    assert.equal(code, 1);
});

test('vitals failed or empty query cannot overwrite saved state or mark it healthy', async () => {
    const today = new Date();
    const date = vitals.playDate(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()) - 86400000);
    for (const fail of [reply({}, 401), reply({ rows: [] })]) {
        let dbWrites = 0;
        const code = await fixture('com.sample.app', async (url, opts) => {
            if (url.startsWith('https://example.invalid')) dbWrites++;
            assert.ok(!url.startsWith('https://example.invalid'), 'No DB writes on unavailable data');
            if (!url.endsWith(':query')) return reply({ freshnessInfo: { freshness: [{ aggregationPeriod: 'DAILY', latestEndTime: date }] } });
            const body = JSON.parse(opts.body);
            if (url.includes('anrRate')) return fail;
            return reply({ rows: [{ startTime: body.timelineSpec.startTime, metrics: [
                { metric: body.metrics[0], decimalValue: { value: '0' } },
                { metric: 'distinctUsers', decimalValue: { value: '40' } }
            ] }] });
        }, vitals.main);
        assert.equal(dbWrites, 0);
        assert.equal(code, 1);
    }
});

test('confirmed zero crash/ANR with actual usage stays valid; a failed summary PATCH is non-green', async () => {
    const now = new Date();
    const date = vitals.playDate(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - 86400000);
    let rows;
    const code = await fixture('com.sample.app', async (url, opts) => {
        if (url.endsWith(':query')) {
            const body = JSON.parse(opts.body);
            assert.match(body.metrics[0], /^userPerceived.*28dUserWeighted$/);
            return reply({ rows: [{ startTime: body.timelineSpec.startTime, metrics: [
                { metric: body.metrics[0], decimalValue: { value: '0' } },
                { metric: 'distinctUsers', decimalValue: { value: '40' } }
            ] }] });
        }
        if (url.endsWith('MetricSet')) return reply({ freshnessInfo: { freshness: [{ aggregationPeriod: 'DAILY', latestEndTime: date }] } });
        if (url.endsWith('/game_vitals_metrics')) { rows=JSON.parse(opts.body); return reply(null, 201); }
        if (opts.method === 'PATCH') return reply([]);
        throw new Error('unexpected request');
    }, vitals.main);
    assert.equal(rows[0].crash_rate, 0);
    assert.equal(rows[0].anr_rate, 0);
    assert.equal(rows[0].health_status, 'healthy');
    assert.equal(code, 1);
});

test('held feeds cannot use Google or Supabase from CI even with opt-in flag', async () => {
    const old = global.fetch, oldCI = process.env.GITHUB_ACTIONS;
    const previousArgv = process.argv.slice();
    process.env.GITHUB_ACTIONS = 'true'; process.argv.push('--allow-temporary-play-edit');
    global.fetch = async () => assert.fail('Network must not be attempted');
    try {
        await assert.rejects(tracks.run(), /HELD/);
        await assert.rejects(listings.main(), /HELD/);
        await assert.rejects(tracks.fetchTracksForApp('fixture', 'com.sample.app', true), /explicit/);
        assert.throws(conversions.main, /HELD/);
    } finally {
        global.fetch = old; process.argv = previousArgv;
        if (oldCI === undefined) delete process.env.GITHUB_ACTIONS; else process.env.GITHUB_ACTIONS = oldCI;
    }
});

test('sensitive response bodies and credential JSON parse errors never enter diagnostics', async () => {
    const sentinel = 'PRIVATE_PURCHASE_TOKEN_OR_DRAFT_42';
    assert.throws(() => parseServiceAccount(sentinel), err => {
        assert.match(err.message, /Invalid GOOGLE_SERVICE_ACCOUNT_JSON/);
        assert.ok(!err.message.includes(sentinel));
        return true;
    });
    assert.ok(!safeFailure(new Error(sentinel)).includes(sentinel));
    const captured = [], oldWarn = console.warn;
    console.warn = (...args) => captured.push(args.join(' '));
    try {
        const code = await fixture('com.sample.app', async (url) => {
            if (url.includes('/inappproducts?')) return reply({ inappproduct: [{ sku: 'sample' }] });
            return reply({ message: sentinel }, 403);
        }, iap.main);
        assert.equal(code, 1);
        assert.match(captured.join(' '), /HTTP 403/);
        assert.ok(!captured.join(' ').includes(sentinel));
    } finally { console.warn = oldWarn; }
});