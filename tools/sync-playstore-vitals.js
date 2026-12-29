/**
 * Google Play Developer Reporting API (Android Vitals) ? Supabase sync
 * Can be run manually or via GitHub Actions.
 *
 * Env vars:
 *   SUPABASE_URL              project URL
 *   SUPABASE_SECRET_KEY       service_role / sb_secret_ key
 *   GOOGLE_SERVICE_ACCOUNT_JSON  service account JSON
 *   PLAY_PACKAGE_NAMES        optional comma list; defaults to appIds from games table
 */
const crypto = require('crypto');
const { parseVitalsQueryResponse, assessVitalsHealth } = require('./vitals-utils');
const { createSyncTally, assertOkResponse, assertGamePatch, requirePackageList, readGooglePages, SafeSyncError, safeFailure, parseServiceAccount } = require('./http-utils.js');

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
        scope: 'https://www.googleapis.com/auth/playdeveloperreporting',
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
    if (!tok?.access_token || typeof tok.access_token !== 'string') throw new SafeSyncError('Google token response missing access_token');
    return tok.access_token;
}

const METRIC_KEYS = {
    crashRate: 'userPerceivedCrashRate28dUserWeighted',
    anrRate: 'userPerceivedAnrRate28dUserWeighted'
};

function metricSetUrl(pkg, metricType) {
    return `https://playdeveloperreporting.googleapis.com/v1beta1/apps/${encodeURIComponent(pkg)}/${metricType}MetricSet`;
}

async function getFreshEndDate(token, pkg, metricType) {
    const res = await fetch(metricSetUrl(pkg, metricType), { headers: { Authorization: `Bearer ${token}` } });
    await assertOkResponse(res, `${metricType} freshness query`);
    const meta = await res.json();
    const date = meta?.freshnessInfo?.freshness?.find(item => item.aggregationPeriod === 'DAILY')?.latestEndTime;
    if (!date || !Number.isInteger(date.year) || !Number.isInteger(date.month) || !Number.isInteger(date.day)) {
        throw new SafeSyncError(`${metricType}: daily freshness unavailable`);
    }
    const stamp = Date.UTC(date.year, date.month - 1, date.day);
    const parsed = new Date(stamp);
    if (parsed.getUTCDate() !== date.day || parsed.getUTCMonth() + 1 !== date.month || parsed.getUTCFullYear() !== date.year ||
        stamp > Date.now() + 86400000 || stamp < Date.now() - 7 * 86400000) {
        throw new SafeSyncError(`${metricType}: stale or invalid daily freshness; preserving prior metrics`);
    }
    return stamp;
}

function playDate(stamp) {
    const d = new Date(stamp);
    return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(),
        timeZone: { id: 'America/Los_Angeles' } };
}

async function queryMetric(token, packageName, metricType, endDate) {
    const metricKey = METRIC_KEYS[metricType];
    const startTime = playDate(endDate - 86400000);
    const res = await fetch(`${metricSetUrl(packageName, metricType)}:query`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            timelineSpec: { aggregationPeriod: 'DAILY', startTime, endTime: playDate(endDate) },
            metrics: [metricKey, 'distinctUsers']
        })
    });
    await assertOkResponse(res, `${metricType} query`);
    const raw = await res.json();
    // Exactly one non-dimensional daily row is expected. Never translate
    // suppressed/malformed/no-data responses into healthy zero rates.
    const row = raw?.rows?.[0];
    if (!Array.isArray(raw?.rows) || raw.rows.length !== 1 || raw.nextPageToken ||
        row?.startTime?.year !== startTime.year || row.startTime.month !== startTime.month || row.startTime.day !== startTime.day) {
        throw new SafeSyncError(`${metricType}: no complete daily snapshot for requested date`);
    }
    const info = parseVitalsQueryResponse(raw, metricKey);
    if (!Number.isFinite(info.rate) || info.rate < 0 || info.rate > 1 ||
        !Number.isFinite(info.distinctUsers) || info.distinctUsers <= 0) {
        throw new SafeSyncError(`${metricType}: unavailable/invalid data; preserving prior metrics`);
    }
    return info;
}

async function main() {
    const url = need('SUPABASE_URL');
    const key = need('SUPABASE_SECRET_KEY');
    const saRaw = need('GOOGLE_SERVICE_ACCOUNT_JSON');
    const sa = parseServiceAccount(saRaw);

    console.log('Authenticating with Google Play Developer Reporting API (Vitals)...');
    const token = await getAccessToken(sa);

    let packages = (process.env.PLAY_PACKAGE_NAMES || '')
        .split(',').map(s => s.trim()).filter(Boolean);

    if (packages.length === 0) {
        const res = await fetch(`${url}/rest/v1/games?select=id,appId`, {
            headers: { apikey: key, Authorization: `Bearer ${key}` }
        });
        await assertOkResponse(res, 'Fetch games');
        const rows = await res.json();
        packages = [...new Set(rows.map(g => g.appId || g.id).filter(Boolean))];
    }

    packages = requirePackageList(packages);
    console.log(`Syncing Android Vitals for ${packages.length} game(s)...`);
    let count = 0;

    const tally = createSyncTally('sync-vitals');
    for (const pkg of packages) {
        tally.attempt();
        try {
            // Use the same latest complete day for both metrics, with rolling
            // 28-day user-perceived rates (Play's bad-behavior thresholds).
            const date = Math.min(
                await getFreshEndDate(token, pkg, 'crashRate'),
                await getFreshEndDate(token, pkg, 'anrRate')
            );
            const crashInfo = await queryMetric(token, pkg, 'crashRate', date);
            const anrInfo = await queryMetric(token, pkg, 'anrRate', date);

            const health = assessVitalsHealth(crashInfo.rate, anrInfo.rate);

            const row = {
                game_id: pkg,
                crash_rate: crashInfo.rate,
                anr_rate: anrInfo.rate,
                distinct_users: crashInfo.distinctUsers || anrInfo.distinctUsers || null,
                health_status: health.status,
                health_message: health.message,
                crash_near_threshold: health.crashNearThreshold,
                anr_near_threshold: health.anrNearThreshold,
                crash_exceeded_threshold: health.crashExceededThreshold,
                anr_exceeded_threshold: health.anrExceededThreshold,
                synced_at: new Date().toISOString()
            };

            const upsertRes = await fetch(`${url}/rest/v1/game_vitals_metrics`, {
                method: 'POST',
                headers: {
                    apikey: key,
                    Authorization: `Bearer ${key}`,
                    'Content-Type': 'application/json',
                    Prefer: 'resolution=merge-duplicates'
                },
                body: JSON.stringify([row])
            });

            await assertOkResponse(upsertRes, 'Vitals upsert');
            const patchRes = await fetch(`${url}/rest/v1/games?id=eq.${encodeURIComponent(pkg)}`, {
                method: 'PATCH',
                headers: {
                    apikey: key,
                    Authorization: `Bearer ${key}`,
                    'Content-Type': 'application/json',
                    Prefer: 'return=representation'
                },
                body: JSON.stringify({
                    vitals_crash_rate: crashInfo.rate,
                    vitals_anr_rate: anrInfo.rate,
                    vitals_health_status: health.status
                })
            });
            await assertGamePatch(patchRes, pkg);
            count++;
        } catch (err) {
            console.warn(`Error syncing vitals for ${pkg}: ${safeFailure(err)}`);
            tally.failure();
        }
    }

    const { exitCode } = tally.finish();
    if (exitCode) process.exitCode = exitCode;

    console.log(`Successfully updated vitals metrics for ${count} game(s).`);
}

if (require.main === module) {
    main().catch(err => {
        console.error('Fatal error in sync-playstore-vitals:', safeFailure(err));
        process.exit(1);
    });
}

module.exports = { main, getFreshEndDate, queryMetric, playDate };
