import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { run } = require('../scheduled-feed');
const { publicConfig } = require('../scheduled-catalog');
const sentinel = 'PRIVATE_REVIEW_REFUND_RATE_SENTINEL';

test('private wrapper discards successful and failed child stdout/stderr, no workflow command side channels', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'private-feed-test-'));
    const summary = path.join(dir, 'summary');
    const commandFiles = ['GITHUB_OUTPUT','GITHUB_ENV','GITHUB_PATH','GITHUB_STATE'];
    const env = {
        ...process.env,
        SUPABASE_URL: publicConfig().url, SUPABASE_SECRET_KEY: 'fixture',
        GOOGLE_SERVICE_ACCOUNT_JSON: 'fixture', REVIEW_IMPORT_VERIFIED: 'true',
        GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summary,
        ...Object.fromEntries(commandFiles.map(k => [k, path.join(dir,k)]))
    };
    const messages = [], original = console.log;
    console.log = (...args) => messages.push(args.join(' '));
    try {
        for (const status of [0,1]) {
            const result = run('voided-purchases', env, (node, args, options) => {
                assert.match(args[0], /sync-playstore-voided-purchases\.js$/);
                assert.equal(options.stdio, 'ignore');
                for (const key of [...commandFiles,'GITHUB_STEP_SUMMARY']) {
                    assert.equal(options.env[key], undefined);
                }
                // Deliberately emit private-looking successful data and an
                // error to actual OS streams: neither can reach Action logs.
                const child = spawnSync(node, ['-e',
                    'console.log(' + JSON.stringify(sentinel) + ');' +
                    'console.error(' + JSON.stringify(sentinel) + ');process.exitCode=' + status
                ], options);
                assert.equal(child.stdout, null);
                assert.equal(child.stderr, null);
                return child;
            });
            assert.equal(result, status);
        }
        assert.equal(run('vitals', env, () => ({error:new Error(sentinel), status:null})), 1);
        assert.equal(run('reviews', env, () => { throw new Error(sentinel); }), 1);
        assert.equal(run(sentinel, env, () => assert.fail('Unknown feed must not run')), 1);
        const reported = messages.join('\n') + '\n' + fs.readFileSync(summary,'utf8');
        assert.match(reported,/voided-purchases: completed/);
        assert.match(reported,/voided-purchases: failed or incomplete/);
        assert.doesNotMatch(reported,new RegExp(sentinel));
        assert.ok(commandFiles.every(k=>!fs.existsSync(env[k])));
    } finally {
        console.log=original;
        // Only remove exact locally-created fixture files.
        if (fs.existsSync(summary)) fs.unlinkSync(summary);
        fs.rmdirSync(dir);
    }
});