/**
 * Google Play Tracks & Staged Rollout ? Supabase sync
 * Can be run manually or in GitHub Actions.
 *
 * Env vars:
 *   SUPABASE_URL              project URL
 *   SUPABASE_SECRET_KEY       service_role / sb_secret_ key
 *   GOOGLE_SERVICE_ACCOUNT_JSON  service account JSON
 *   PLAY_PACKAGE_NAMES        optional comma list; defaults to appIds from games table
 */
const crypto = require('crypto');
const { parseTrackReleases } = require('./tracks-utils.js');
const { createSyncTally, assertOkResponse, assertGamePatch, requirePackageList, readGooglePages, SafeSyncError, safeFailure, parseServiceAccount } = require('./http-utils.js');

const API = 'https://androidpublisher.googleapis.com/androidpublisher/v3';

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
    if (!tok?.access_token || typeof tok.access_token !== 'string') throw new SafeSyncError('Google token response missing access_token');
    return tok.access_token;
}

async function fetchTracksForApp(token, packageName, allowTemporaryEdit = false) {
    if (!allowTemporaryEdit || process.env.GITHUB_ACTIONS === 'true') throw new SafeSyncError('Temporary Google Play edits require explicit manual authorization');
    requirePackageList([packageName]);
    const editRes = await fetch(`${API}/applications/${packageName}/edits`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
        }
    });
    await assertOkResponse(editRes, 'Create temporary Play edit');
    const editData = await editRes.json();
    const editId = editData.id;
    if (typeof editId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(editId)) throw new SafeSyncError('Invalid Play edit ID');

    try {
        const tracksRes = await fetch(`${API}/applications/${packageName}/edits/${editId}/tracks`, {
            headers: {
                Authorization: `Bearer ${token}`
            }
        });
        await assertOkResponse(tracksRes, 'Fetch tracks');
        const rawTracks = await tracksRes.json();
        if (!Array.isArray(rawTracks?.tracks) || !rawTracks.tracks.length ||
            rawTracks.tracks.some(track => !track?.track ||
                (track.releases !== undefined && !Array.isArray(track.releases)))) {
            throw new SafeSyncError('Missing or malformed tracks; preserving previous CMS state');
        }
        return parseTrackReleases(rawTracks);
    } finally {
        const cleanup = await fetch(`${API}/applications/${packageName}/edits/${editId}`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${token}` }
        });
        await assertOkResponse(cleanup, 'Delete temporary Play edit');
    }
}

async function run() {
    // Creating an edit invalidates any other active edit by this Google identity.
    // Never enable this on a schedule: use a dedicated idle service account and explicit approval.
    if (!process.argv.includes('--allow-temporary-play-edit') || process.env.GITHUB_ACTIONS === 'true') {
        throw new SafeSyncError('HELD: tracks require an explicitly authorized temporary edit outside CI');
    }
    const supabaseUrl = need('SUPABASE_URL').replace(/\/$/, '');
    const supabaseKey = need('SUPABASE_SECRET_KEY');
    const saRaw = need('GOOGLE_SERVICE_ACCOUNT_JSON');

    const sa = parseServiceAccount(saRaw);

    console.log('[sync-tracks] Authenticating with Google Play Developer API...');
    const token = await getAccessToken(sa);

    let packages = (process.env.PLAY_PACKAGE_NAMES || '')
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);

    if (packages.length === 0) {
        const gRes = await fetch(`${supabaseUrl}/rest/v1/games?select=id,appId`, {
            headers: {
                apikey: supabaseKey,
                Authorization: `Bearer ${supabaseKey}`
            }
        });
        await assertOkResponse(gRes, 'Fetch games from Supabase');
        const games = await gRes.json();
        packages = [...new Set(games.map(g => g.appId || g.id).filter(Boolean))];
    }

    packages = requirePackageList(packages);
    console.log(`[sync-tracks] Found ${packages.length} game(s) to inspect tracks: ${packages.join(', ')}`);

    const tally = createSyncTally('sync-tracks');
    for (const pkg of packages) {
        tally.attempt();
        try {
            console.log(`[sync-tracks] Inspecting tracks for ${pkg}...`);
            const tracks = await fetchTracksForApp(token, pkg, true);
            const prodTrack = tracks.production || {};
            const prodRel = prodTrack.currentRelease || {};

            const updatePayload = {
                track_releases: tracks,
                tracks_synced_at: new Date().toISOString()
            };

            if (prodRel && prodRel.status) {
                updatePayload.rollout_status = prodRel.status;
                updatePayload.rollout_percentage = prodRel.rolloutPercentage;
                updatePayload.active_version_code = prodRel.versionCode;
                updatePayload.active_version_name = prodRel.name;
                updatePayload.release_notes = prodRel.notes || {};
            }

            const patchRes = await fetch(`${supabaseUrl}/rest/v1/games?id=eq.${encodeURIComponent(pkg)}`, {
                method: 'PATCH',
                headers: {
                    apikey: supabaseKey,
                    Authorization: `Bearer ${supabaseKey}`,
                    'Content-Type': 'application/json',
                    Prefer: 'return=representation'
                },
                body: JSON.stringify(updatePayload)
            });

            await assertGamePatch(patchRes, pkg);
            console.log(`[sync-tracks] Updated track snapshot for ${pkg}`);
        } catch (err) {
            console.error(`[sync-tracks] Error processing ${pkg}:`, safeFailure(err));
            tally.failure();
        }
    }

    const { exitCode } = tally.finish();
    if (exitCode) process.exitCode = exitCode;

    console.log('[sync-tracks] Finished track synchronization.');
}

if (require.main === module) {
    run().catch(err => {
        console.error('[sync-tracks] Fatal:', safeFailure(err));
        process.exit(1);
    });
}

module.exports = {
    fetchTracksForApp, run
};
