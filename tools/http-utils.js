/**
 * Shared robustness helpers for the tools/ sync scripts.
 */

/**
 * Throws when an HTTP response is not ok and returns it otherwise.
 *
 * Without this, a 401/500 body was parsed as JSON and treated as an empty
 * result set, so "the API rejected us" looked identical to "there is no data
 * yet" - and the cron job stayed green while syncing nothing.
 */
class SafeSyncError extends Error {}

// Third-party bodies, URL/JSON parsing exceptions, rejected rows, and nested
// errors can contain secrets or personal data. Only locally authored
// diagnostics are safe to log in Actions.
function safeFailure(err) {
    return err instanceof SafeSyncError ? err.message : 'Unexpected failure (details withheld)';
}

function parseServiceAccount(raw) {
    try {
        return JSON.parse(raw);
    } catch (_) {
        throw new SafeSyncError('Invalid GOOGLE_SERVICE_ACCOUNT_JSON');
    }
}

async function assertOkResponse(res, label) {
    if (res.ok) return res;

    const status = Number.isInteger(res.status) ? res.status : 'unknown';
    throw new SafeSyncError(`${label} request failed: HTTP ${status}`);
}

/**
 * Counts per-item outcomes so a partially failed sync run exits non-zero
 * instead of reporting success.
 */
function createSyncTally(label, log = console.log) {
    let attempted = 0;
    let failed = 0;

    return {
        attempt() {
            attempted += 1;
        },
        failure() {
            failed += 1;
        },
        finish() {
            const synced = attempted - failed;
            log(`[${label}] ${synced}/${attempted} item(s) synced${failed ? `, ${failed} failed` : ''}.`);
            return { attempted, failed, exitCode: failed > 0 || attempted === 0 ? 1 : 0 };
        },
    };
}

// Require a matching row so a successful PATCH affecting zero rows cannot pass.
async function assertGamePatch(res, packageName) {
    await assertOkResponse(res, 'games update');
    const rows = await res.json();
    if (!Array.isArray(rows) || rows.length !== 1 || rows[0]?.id !== packageName) {
        throw new SafeSyncError('games update did not affect exactly the expected game');
    }
}

function requirePackageList(packages) {
    const unique = [...new Set(packages)];
    if (!unique.length) throw new SafeSyncError('No packages configured or found; no feed was synced');
    if (unique.some(pkg => typeof pkg !== 'string' || !/^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+$/.test(pkg))) {
        throw new SafeSyncError('Invalid package identifier; refusing unsafe request');
    }
    return unique;
}

// Accept an omitted list as empty, as Google's protobuf JSON may omit empty
// arrays. Fail on an error envelope or malformed/repeated token. Do not write
// rows until all pages have been read successfully.
async function readGooglePages(url, token, listKey, label) {
    const rows = [], seen = new Set();
    let nextToken = '';
    do {
        const pageUrl = new URL(url);
        if (nextToken) pageUrl.searchParams.set('token', nextToken);
        const res = await fetch(pageUrl.toString(), { headers: { Authorization: `Bearer ${token}` } });
        await assertOkResponse(res, label);
        const data = await res.json();
        if (!data || typeof data !== 'object' || Array.isArray(data) || data.error ||
            Object.keys(data).some(k => ![listKey, 'kind', 'tokenPagination', 'pageInfo'].includes(k)) ||
            (data.tokenPagination !== undefined && (!data.tokenPagination || typeof data.tokenPagination !== 'object')) ||
            (data[listKey] !== undefined && !Array.isArray(data[listKey]))) {
            throw new SafeSyncError(`${label}: malformed list response`);
        }
        rows.push(...(data[listKey] || []));
        nextToken = data.tokenPagination?.nextPageToken || '';
        if (typeof nextToken !== 'string' || (nextToken && (seen.has(nextToken) || seen.size >= 100))) {
            throw new SafeSyncError(`${label}: invalid or excessive pagination; no rows written`);
        }
        if (nextToken) seen.add(nextToken);
    } while (nextToken);
    return rows;
}

module.exports = { SafeSyncError, safeFailure, parseServiceAccount, assertOkResponse, createSyncTally, assertGamePatch, requirePackageList, readGooglePages };
