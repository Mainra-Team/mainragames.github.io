// Explicit allowlist. Never invoke Play edit creation, reply senders, or an
// unverified Reporting endpoint from a scheduled/manual workflow dispatch.
'use strict';
const {spawnSync} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { publicConfig } = require('./scheduled-catalog');
const feeds = new Set(['reviews','voided-purchases','inappproducts','vitals']);
function gate(name,env,expectedUrl) {
    if (!feeds.has(name)) return 'held: not an approved unattended read/import';
    if (name === 'reviews' && env.REVIEW_IMPORT_VERIFIED !== 'true') return 'held: legacy DB triggers/queue worker must first be disabled and verified';
    const missing = ['SUPABASE_URL','SUPABASE_SECRET_KEY','GOOGLE_SERVICE_ACCOUNT_JSON'].filter(k=>!env[k]?.trim());
    if (missing.length) return 'unavailable: missing '+missing.join(', ');
    if (env.SUPABASE_URL.replace(/\/+$/,'') !== expectedUrl) return 'unavailable: CMS URL does not match public project';
    return null;
}
function run(name,env=process.env,executor=spawnSync) {
    const reason = gate(name,env,publicConfig().url);
    const report = msg => {
        const line = (feeds.has(name) ? name : 'unknown feed') + ': '+msg;
        console.log(line);
        if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY,line+'\n');
    };
    if (reason) { report(reason); return 1; }
    // Private data includes successful aggregate counts, rates, and review/
    // refund statuses, not just API error bodies. The scheduled wrapper emits
    // only its own fixed status; discard child stdout/stderr completely.
    // Do not pass Actions command-file destinations to a child process.
    const childEnv = { ...env };
    for (const key of ['GITHUB_STEP_SUMMARY','GITHUB_OUTPUT','GITHUB_ENV','GITHUB_PATH','GITHUB_STATE']) {
        delete childEnv[key];
    }
    let result;
    try {
        result = executor(process.execPath,[path.join(__dirname,'sync-playstore-'+name+'.js')],{
            env:childEnv,stdio:'ignore'
        });
    } catch (_) {
        report('failed to start; private details withheld. Other feeds continue independently.');
        return 1;
    }
    if (!result || result.status !== 0 || result.error) { report('failed or incomplete; private details withheld. Other feeds continue independently.'); return 1; }
    report('completed'); return 0;
}
if(require.main===module) process.exitCode=run(process.argv[2]);
module.exports={gate,run};
