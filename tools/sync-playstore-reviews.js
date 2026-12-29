/**
 * Google Play reviews ⇄ Supabase sync (used by GitHub Actions, runnable locally).
 *
 * Env vars:
 *   SUPABASE_URL              project URL
 *   SUPABASE_SECRET_KEY       service_role / sb_secret_ key
 *   GOOGLE_SERVICE_ACCOUNT_JSON  service account JSON (Play Console → Users & permissions)
 *   PLAY_PACKAGE_NAMES        optional comma list; defaults to appIds from the games table
 *
 * Behaviour:
 *   1. Fetch recent reviews per package (reviews.list)
 *   2. Upsert into game_reviews (preserves admin reply drafts)
 *   3. Import only. Never publish queued or saved replies.
 */
const crypto = require('crypto');
const { assertOkResponse, createSyncTally, SafeSyncError, safeFailure, parseServiceAccount, requirePackageList } = require('./http-utils.js');

function need(name) {
    const v = (process.env[name] || '').trim();
    if (!v) throw new SafeSyncError(`Missing env var ${name}`);
    return v;
}

function b64url(buf) {
    return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function getAccessToken(sa) {
    const now = Math.floor(Date.now() / 1000);
    const claims = {
        iss: sa.client_email,
        scope: 'https://www.googleapis.com/auth/androidpublisher',
        aud: sa.token_uri || 'https://oauth2.googleapis.com/token',
        iat: now,
        exp: now + 3600
    };
    const unsigned = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify(claims))}`;
    const sign = crypto.createSign('RSA-SHA256');
    sign.update(unsigned);
    const jwt = `${unsigned}.${b64url(sign.sign(sa.private_key))}`;
    const res = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt })
    });
    await assertOkResponse(res, 'Token exchange');
    const tok = await res.json();
    return tok.access_token;
}

function mapReview(r, appId) {
    const c = (r.comments || []).find(comment => comment.userComment)?.userComment || {};
    const reply = (r.comments || []).find(comment => comment.developerComment)?.developerComment || {};
    const lm = (c.lastModified && (c.lastModified.seconds || c.lastModified.serverValue)) || null;

    let content = '';
    if (typeof c.text === 'string') {
        content = c.text;
    } else if (Array.isArray(c.text)) {
        content = c.text[0] || '';
    }

    let replyText = null;
    if (typeof reply.text === 'string') {
        replyText = reply.text;
    } else if (Array.isArray(reply.text)) {
        replyText = reply.text[0] || '';
    }

    const dm = c.deviceMetadata || (Array.isArray(c.deviceMetadata) ? c.deviceMetadata[0] : null) || {};
    let deviceName = dm.productName || '';
    if (!deviceName && dm.manufacturer && (dm.deviceModel || c.device)) {
        deviceName = `${dm.manufacturer} ${dm.deviceModel || c.device}`.trim();
    }
    if (!deviceName) {
        deviceName = c.device || dm.deviceModel || null;
    }

    const row = {
        review_id: r.reviewId,
        game_id: appId,
        author_name: (r.authorName && (r.authorName.displayName || r.authorName)) || c.authorName || 'Anonymous',
        content: content,
        star_rating: c.starRating || null,
        versionCode: c.appVersionName || (c.appVersionCode ? String(c.appVersionCode) : null),
        device: deviceName || c.device || null,
        device_name: deviceName || null,
        android_os_version: typeof c.androidOsVersion === 'number' ? c.androidOsVersion : null,
        app_version_code: typeof c.appVersionCode === 'number' ? c.appVersionCode : null,
        app_version_name: c.appVersionName || null,
        thumbs_up_count: typeof c.thumbsUpCount === 'number' ? c.thumbsUpCount : 0,
        thumbs_down_count: typeof c.thumbsDownCount === 'number' ? c.thumbsDownCount : 0,
        device_metadata: dm && Object.keys(dm).length > 0 ? dm : null,
        review_timestamp: lm ? Number(lm) * 1000 : null,
        lang: c.reviewerLanguage || c.reviewLanguage || null,
        source: 'playstore'
    };

    if (replyText) {
        row.reply_text = replyText;
        const replyLm = reply.lastModified && (reply.lastModified.seconds || reply.lastModified.serverValue);
        row.replySentAt = replyLm ? new Date(Number(replyLm) * 1000).toISOString() : new Date().toISOString();
    }
    return row;
}

async function listReviews(token, packageName) {
    const out = [];
    let pageToken = '';
    const seenTokens = new Set();
    for (let page = 0; page < 12; page++) {
        const qs = new URLSearchParams({ maxResults: '50' });
        if (pageToken) qs.set('token', pageToken);
        const res = await fetch(`https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(packageName)}/reviews?${qs}`, {
            headers: { Authorization: `Bearer ${token}` }
        });
        await assertOkResponse(res, `list reviews ${packageName}`);
        const data = await res.json();
        if (!data || typeof data !== 'object' || Array.isArray(data) ||
            (data.reviews !== undefined && !Array.isArray(data.reviews)) ||
            (data.tokenPagination !== undefined && (!data.tokenPagination ||
                typeof data.tokenPagination !== 'object' || Array.isArray(data.tokenPagination)))) {
            throw new SafeSyncError('Invalid reviews response');
        }
        const reviews = data.reviews || [];
        if (reviews.some(review => !review || typeof review.reviewId !== 'string' || !review.reviewId.trim())) {
            throw new SafeSyncError('Invalid review identity');
        }
        const next = data.tokenPagination?.nextPageToken;
        if (next !== undefined && typeof next !== 'string') throw new SafeSyncError('Invalid review pagination token');
        if (next && seenTokens.has(next)) throw new SafeSyncError('Review pagination repeated a token');
        out.push(...reviews.slice(0, 150 - out.length));
        if (!next || out.length >= 150) return out;
        seenTokens.add(next);
        pageToken = next;
    }
    throw new SafeSyncError('Review pagination limit reached before completion');
}

const resolutionHeader = ignore => ignore ? 'resolution=ignore-duplicates,return=minimal' : 'resolution=merge-duplicates,return=minimal';

async function supabase(cfg, table, rows, { onConflict, columns, ignoreDuplicates = false } = {}) {
    const qs = new URLSearchParams();
    if (onConflict) qs.set('on_conflict', onConflict);
    if (columns) qs.set('columns', columns);
    const res = await fetch(`${cfg.url}/rest/v1/${table}?${qs}`, {
        method: 'POST',
        headers: {
            apikey: cfg.key,
            Authorization: `Bearer ${cfg.key}`,
            'Content-Type': 'application/json',
            Prefer: resolutionHeader(ignoreDuplicates)
        },
        body: JSON.stringify(rows)
    });
    await assertOkResponse(res, 'Supabase review write');
}

async function supabaseSelect(cfg, table, params) {
    const qs = new URLSearchParams(params);
    const res = await fetch(`${cfg.url}/rest/v1/${table}?${qs}`, {
        headers: { apikey: cfg.key, Authorization: `Bearer ${cfg.key}` }
    });
    await assertOkResponse(res, 'Supabase review read');
    return res.json();
}

/** Import only; never overwrite existing draft or sent reply fields. */
async function importRows(cfg, rows) {
    if (!rows.length) return;
    const groups = new Map();
    for (const row of rows) {
        if (!row.review_id || !row.game_id) throw new SafeSyncError('Review missing identity');
        const keys = Object.keys(row).sort().join(',');
        if (!groups.has(keys)) groups.set(keys, []);
        groups.get(keys).push(row);
    }
    for (const [columns, group] of groups) {
        // New reviews include already-published replies. Existing rows are untouched.
        await supabase(cfg, 'game_reviews', group, {
            onConflict: 'review_id', columns, ignoreDuplicates: true
        });
    }
    const metadata = rows.map(({ reply_text, replySentAt, ...review }) => review);
    await supabase(cfg, 'game_reviews', metadata, {
        onConflict: 'review_id', columns: Object.keys(metadata[0]).join(',')
    });
    // Fill only a completely untouched reply slot. A concurrent admin draft
    // cannot be overwritten because the DB filters atomically.
    for (const row of rows.filter(row => row.reply_text && row.replySentAt)) {
        const qs = new URLSearchParams({
            review_id: 'eq.' + row.review_id, game_id: 'eq.' + row.game_id,
            source: 'eq.playstore', reply_text: 'is.null',
            reply_timestamp: 'is.null', replySentAt: 'is.null'
        });
        const res = await fetch(cfg.url + '/rest/v1/game_reviews?' + qs, {
            method: 'PATCH',
            headers: { apikey: cfg.key, Authorization: 'Bearer ' + cfg.key, 'Content-Type': 'application/json' },
            body: JSON.stringify({ reply_text: row.reply_text, replySentAt: row.replySentAt })
        });
        await assertOkResponse(res, 'import published reply');
    }
}

async function main({ accessToken = getAccessToken } = {}) {
    const cfg = { url: need('SUPABASE_URL').replace(/\/+$/, ''), key: need('SUPABASE_SECRET_KEY') };
    const sa = parseServiceAccount(need('GOOGLE_SERVICE_ACCOUNT_JSON'));
    const token = await accessToken(sa);
    let packages = (process.env.PLAY_PACKAGE_NAMES || '').split(',').map(s => s.trim()).filter(Boolean);
    if (packages.length === 0) {
        const games = await supabaseSelect(cfg, 'games', { select: 'appId' });
        packages = [...new Set(games.map(g => g.appId).filter(Boolean))];
    }
    packages = requirePackageList(packages);
    console.log('Packages:', packages.join(', '));
    let fetched = 0;
    const tally = createSyncTally('sync-reviews');
    for (const pkg of packages) {
        tally.attempt();
        try {
            const raw = await listReviews(token, pkg);
            const rows = raw.map(r => mapReview(r, pkg));
            await importRows(cfg, rows);
            fetched += rows.length;
        } catch (err) {
            console.error('Review sync failed for ' + pkg + ': ' + safeFailure(err));
            tally.failure();
        }
    }
    const result = tally.finish();
    console.log('Fetched ' + fetched + ' reviews. No replies published.');
    return result;
}

if (require.main === module) {
    main().then(result => { process.exitCode = result.exitCode; }).catch(err => { console.error('reviews sync failed:', safeFailure(err)); process.exit(1); });
}

module.exports = { main, mapReview, importRows, listReviews };
