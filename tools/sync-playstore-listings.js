/**
 * Google Play Store Listings (edits.listings) ? Supabase sync
 * Can be run manually or via GitHub Actions.
 *
 * Env vars:
 *   SUPABASE_URL              project URL
 *   SUPABASE_SECRET_KEY       service_role / sb_secret_ key
 *   GOOGLE_SERVICE_ACCOUNT_JSON  service account JSON
 *   PLAY_PACKAGE_NAMES        optional comma list; defaults to appIds from games table
 */
const crypto = require('crypto');
const { parseStoreListingsResponse, mergeListingIntoGame } = require('./store-listings-utils');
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

async function createEdit(token, packageName) {
    const res = await fetch(`https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${packageName}/edits`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` }
    });
    await assertOkResponse(res, 'Create temporary Play edit');
    const data = await res.json();
    if (typeof data.id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(data.id)) throw new SafeSyncError('Invalid Play edit ID');
    return data.id;
}

async function deleteEdit(token, packageName, editId) {
    const res = await fetch(`https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${packageName}/edits/${editId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` }
    });
    await assertOkResponse(res, 'Delete temporary Play edit');
}

async function fetchListings(token, packageName, editId) {
    const url = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${packageName}/edits/${editId}/listings`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    await assertOkResponse(res, 'Fetch listings');
    return await res.json();
}

async function main() {
    if (!process.argv.includes('--allow-temporary-play-edit') || process.env.GITHUB_ACTIONS === 'true') {
        throw new SafeSyncError('HELD: listings require an explicitly authorized temporary edit outside CI');
    }
    const url = need('SUPABASE_URL');
    const key = need('SUPABASE_SECRET_KEY');
    const saRaw = need('GOOGLE_SERVICE_ACCOUNT_JSON');
    const sa = parseServiceAccount(saRaw);

    console.log('Authenticating with Google Play Developer API (Store Listings)...');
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
    console.log(`Pulling store listings for ${packages.length} package(s)...`);
    let totalSynced = 0;

    const tally = createSyncTally('sync-listings');
    for (const pkg of packages) {
        tally.attempt();
        let editId = null;
        let failed = false;
        try {
            editId = await createEdit(token, pkg);
            const rawResponse = await fetchListings(token, pkg, editId);
            if (!Array.isArray(rawResponse?.listings) || !rawResponse.listings.length ||
                rawResponse.listings.some(item => !item?.language || !item.title ||
                    typeof item.shortDescription !== 'string' || typeof item.fullDescription !== 'string')) {
                throw new SafeSyncError('Missing or malformed listings; preserving previous CMS state');
            }
            const listings = parseStoreListingsResponse(rawResponse, pkg);
            console.log(`  -> found ${listings.length} locale(s) for ${pkg}`);

            if (listings.length > 0) {
                const upsertRes = await fetch(`${url}/rest/v1/game_store_listings`, {
                    method: 'POST',
                    headers: {
                        apikey: key,
                        Authorization: `Bearer ${key}`,
                        'Content-Type': 'application/json',
                        Prefer: 'resolution=merge-duplicates'
                    },
                    body: JSON.stringify(listings)
                });
                await assertOkResponse(upsertRes, 'store listings upsert');
                const merged = mergeListingIntoGame(listings, 'id-ID');
                // The catalog title/description/video are CMS editorial fields.
                // Update only the dedicated Play metadata mirror.
                const patchRes = await fetch(`${url}/rest/v1/games?id=eq.${encodeURIComponent(pkg)}`, {
                    method: 'PATCH',
                    headers: {
                        apikey: key,
                        Authorization: `Bearer ${key}`,
                        'Content-Type': 'application/json',
                        Prefer: 'return=representation'
                    },
                    body: JSON.stringify({ store_listings: merged.store_listings })
                });
                await assertGamePatch(patchRes, pkg);
                totalSynced += listings.length;
            }
        } catch (err) {
            console.warn(`  -> skipped/error for ${pkg}: ${safeFailure(err)}`);
            failed = true;
        } finally {
            if (editId) {
                try { await deleteEdit(token, pkg, editId); }
                catch (err) { console.error(safeFailure(err)); failed = true; }
            }
            if (failed) tally.failure();
        }
    }

    const { exitCode } = tally.finish();
    if (exitCode) process.exitCode = exitCode;

    console.log(`\n--- Store Listings Summary ---`);
    console.log(`Total multi-language listings synced: ${totalSynced}`);
}

if (require.main === module) {
    main().catch(err => {
        console.error('Fatal error in sync-playstore-listings:', safeFailure(err));
        process.exit(1);
    });
}

module.exports = { main };
