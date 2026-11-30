#!/usr/bin/env node
/**
 * Phase 96 tests: one code base, two servers (PROCESS_ROLE=crm | worker, or not set for both).
 *
 * What matters: a tool job can never start on the CRM (every route that starts a job belongs to the worker, and the
 * CRM refuses those paths before anything runs); the CRM's pages only call what the CRM answers; the Tools page sends
 * its tool calls to the worker and "Add to CRM" to the CRM; each role starts only its own clocks (one campaign sender,
 * one place that resumes interrupted runs); a CRM and a worker side by side are not "two instances"; a typo in the
 * role stops the deploy instead of starting a second sender. And two real processes, started as each role.
 *
 *   node tests/phase96.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const Module = require('module');
const ROOT = path.join(__dirname, '..');

// No database here (and Node 20 has no WebSocket for the real client): every query answers nothing.
const chain = () => {
    const p = Promise.resolve({ data: null, error: null, count: 0 });
    const h = new Proxy(function () {}, {
        get: (_, k) => (k === 'then' ? p.then.bind(p) : k === 'catch' ? p.catch.bind(p) : k === 'finally' ? p.finally.bind(p) : () => h),
        apply: () => h
    });
    return h;
};
const stubs = {
    '@supabase/supabase-js': { createClient: () => ({ from: chain, rpc: chain, storage: { from: chain }, auth: { getUser: async () => ({ data: null, error: new Error('stub') }) } }) },
    dotenv: { config() {} }
};
const realLoad = Module._load;
Module._load = function (req, ...rest) { return stubs[req] !== undefined ? stubs[req] : realLoad.call(this, req, ...rest); };
process.env.SUPABASE_URL = 'http://stub'; process.env.SUPABASE_SERVICE_ROLE_KEY = 'stub';

// Child mode: this file is also the server process for the two-process tests (the real express, the stub database).
if (process.argv[2] === '--serve') {
    require(path.join(ROOT, 'server.js'));
    require(path.join(ROOT, 'src', 'shared')).start();
    return;
}

delete process.env.PROCESS_ROLE; delete process.env.RENDER;
require(path.join(ROOT, 'server.js'));
const S = require(path.join(ROOT, 'src', 'shared'));

let passed = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');

test('PROCESS_ROLE: crm, worker (or tools), or not set; anything else is an error', () => {
    assert.deepStrictEqual(S.parseRole(undefined), { role: 'all', error: null });
    assert.deepStrictEqual(S.parseRole(''), { role: 'all', error: null });
    assert.deepStrictEqual(S.parseRole(' CRM '), { role: 'crm', error: null });
    assert.deepStrictEqual(S.parseRole('worker'), { role: 'worker', error: null });
    assert.deepStrictEqual(S.parseRole('Tools'), { role: 'worker', error: null });
    assert.deepStrictEqual(S.parseRole('all'), { role: 'all', error: null });
    const bad = S.parseRole('wroker');
    assert.ok(bad.error && /wroker/.test(bad.error));
    assert.strictEqual(S.ROLE, 'all', 'with no setting the server is both, as before');
});

test('who owns a path', () => {
    const table = {
        '/api/crm/console': 'crm', '/api/crm/leads': 'crm', '/api/phone/voice': 'crm', '/api/site/work/x': 'crm',
        '/api/leads': 'worker', '/api/leads/reclassify': 'worker', '/api/run-campaign': 'worker', '/api/generate-ig-report': 'worker',
        '/api/fb/page-report': 'worker', '/api/report/1': 'worker', '/api/job/1': 'worker', '/api/job/1/cancel': 'worker', '/api/jobs': 'worker',
        '/api/tools/jobs': 'worker', '/api/budget': 'worker', '/api/actor-status': 'worker', '/api/meta/sync': 'worker', '/api/meta/monthly': 'worker',
        '/api/clients/abc/competitors/discover': 'worker', '/api/content-plan': 'worker', '/api/xp/chat': 'worker', '/api/assistant/ask': 'worker',
        '/api/health': null, '/api/tools/me': null, '/api/me': null, '/api/admin/tools': null, '/api/clients/abc': null, '/api/clients': null,
        '/api/meta/oauth/callback': null, '/api/apify-keys': null, '/api/gemini-keys': null, '/api/tasks': null,
        '/api/crmx': null, '/api/jobsx': null
    };
    for (const [p, want] of Object.entries(table)) assert.strictEqual(S.pathOwner(p), want, p);
    assert.strictEqual(S.pathOwner('/api/leads?page=2'), 'worker');
});

test('every route that starts a job belongs to the worker', () => {
    const files = fs.readdirSync(path.join(ROOT, 'src')).filter(f => f.endsWith('.js'));
    const starters = [];
    for (const f of files) {
        const src = read('src/' + f);
        const re = /\bapp\.(get|post|put|patch|delete)\(\s*(['"`])([^'"`]+)\2/g;
        const hits = [...src.matchAll(re)];
        hits.forEach((m, i) => {
            const body = src.slice(m.index, i + 1 < hits.length ? hits[i + 1].index : src.length);
            if (/\brunJob\(/.test(body)) starters.push(m[3]);
        });
    }
    assert.ok(starters.length >= 15, 'found ' + starters.length);
    for (const p of starters) assert.strictEqual(S.pathOwner(p.replace(/:[A-Za-z]+/g, 'x')), 'worker', p);
});

/** The '/api/…' paths a page names, without the query. */
const pathsIn = src => [...src.matchAll(/['"`](\/api\/[^'"`?$]*)/g)].map(m => m[1]);
test('the CRM\'s pages only call what the CRM answers', () => {
    const files = ['app.js', 'client.js', 'admin.js', 'campaigns.js', 'phone.js', 'website.js'].map(f => 'frontend/app/' + f);
    let n = 0;
    for (const f of files) for (const p of pathsIn(read(f))) { n++; assert.ok(S.serves('crm', S.pathOwner(p)), f + ' calls ' + p + ', which runs on the tools server'); }
    assert.ok(n > 40, 'read ' + n + ' paths');
});

test('the Tools page: tool calls to the worker, who you are and Add to CRM to the CRM', () => {
    const src = read('frontend/app/tools.js');
    const onCrm = p => p.startsWith('/api/crm/') || p === '/api/tools/me';
    assert.match(src, /const onCrm = path => path\.startsWith\('\/api\/crm\/'\) \|\| path === '\/api\/tools\/me';/);
    const paths = pathsIn(src);
    assert.ok(paths.includes('/api/crm/leads') && paths.includes('/api/run-campaign') && paths.includes('/api/tools/me'));
    for (const p of paths) {
        if (onCrm(p)) assert.ok(S.serves('crm', S.pathOwner(p)), p + ' is sent to the CRM, which does not answer it');
        else assert.ok(S.serves('worker', S.pathOwner(p)), p + ' is sent to the tools server, which does not answer it');
    }
    // It learns the address from the CRM, and asks the right server again when one answers 421.
    assert.match(src, /if \(me\.api\) \{ TOOLS_API = me\.api;/);
    assert.match(src, /r\.status === 421 && j\.code === 'wrong_server' && !retried/);
});

// ---- the gate ----
const mkRes = () => ({ code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } });
function through(gate, p) { const res = mkRes(); let on = false; gate({ path: p.replace(/^\/api/, '') }, res, () => { on = true; }); return { on, res }; }
test('the CRM refuses the tools with the tools server\'s address; the worker refuses the CRM', () => {
    const crm = S.makeRoleGate('crm', 'https://edgelead-worker.onrender.com');
    let r = through(crm, '/api/run-campaign');
    assert.strictEqual(r.on, false); assert.strictEqual(r.res.code, 421);
    assert.deepStrictEqual({ code: r.res.body.code, server: r.res.body.server, api: r.res.body.api }, { code: 'wrong_server', server: 'worker', api: 'https://edgelead-worker.onrender.com' });
    assert.ok(through(crm, '/api/crm/leads').on);
    assert.ok(through(crm, '/api/tools/me').on);
    assert.ok(through(crm, '/api/health').on);

    const worker = S.makeRoleGate('worker', null);
    r = through(worker, '/api/crm/console');
    assert.strictEqual(r.on, false); assert.strictEqual(r.res.code, 421); assert.strictEqual(r.res.body.server, 'crm');
    assert.strictEqual(through(worker, '/api/phone/voice').res.code, 421);
    assert.ok(through(worker, '/api/fb/page-report').on);
    assert.ok(through(worker, '/api/job/1').on);
    assert.ok(through(worker, '/api/tools/me').on);

    const both = S.makeRoleGate('all', null);
    for (const p of ['/api/crm/console', '/api/run-campaign', '/api/phone/voice']) assert.ok(through(both, p).on, p);

    const unset = through(S.makeRoleGate('crm', null), '/api/leads');
    assert.strictEqual(unset.res.code, 421); assert.strictEqual(unset.res.body.api, null); assert.match(unset.res.body.error, /TOOLS_API_URL/);
});
test('the gate runs before the tools switch and before any route', () => {
    const core = read('src/01-core.js');
    const g = core.indexOf("app.use('/api/', (req, res, next) => S.roleGate(req, res, next));");
    assert.ok(g > 0 && g < core.indexOf('S.toolGate(req, res, next)'), 'role gate first');
    assert.ok(read('server.js').indexOf("require('./src/00-role')") < read('server.js').indexOf("require('./src/01-core')"));
});

// ---- the clocks ----
test('each role starts only its own clocks', () => {
    assert.deepStrictEqual(S.backgroundFor('crm'), { jobs: false, schedules: false, campaigns: true, geocode: true });
    assert.deepStrictEqual(S.backgroundFor('worker'), { jobs: true, schedules: true, campaigns: false, geocode: false });
    assert.deepStrictEqual(S.backgroundFor('all'), { jobs: true, schedules: true, campaigns: true, geocode: true });
    const rt = read('src/26-runtime.js');
    const start = rt.slice(rt.indexOf('async function start()'), rt.indexOf('    return server;'));
    // the sweep that resumes jobs, the scheduler, the Meta read, the XpulseAI sync, the sender, the map: each behind its flag
    assert.match(start, /if \(BG\.jobs\) \{\s*await sweepStaleJobs\(\);/);
    assert.match(start, /if \(BG\.schedules && SCHEDULER_ENABLED && tools\.reports\)/);
    assert.match(start, /if \(BG\.schedules && SCHEDULER_ENABLED && \(tools\.metaai \|\| tools\.reports\)\)/);
    assert.match(start, /if \(BG\.schedules && tools\.metaai\) \{ try \{ logger\.info\('xp_start'/);
    assert.match(start, /if \(BG\.campaigns\) \{\s*setTimeout\(\(\) => S\.campaignTick/);
    assert.match(start, /if \(BG\.geocode\) setTimeout\(\(\) => S\.geocodeBackfill/);
    assert.strictEqual((start.match(/sweepStaleJobs/g) || []).length, 2, 'no other sweep outside the flag');
    assert.strictEqual((start.match(/campaignTick\(\)/g) || []).length, 2);
});
test('a CRM and a worker side by side are not "two instances"; two of the same are', () => {
    assert.strictEqual(S.roleClash('crm', 'worker'), false);
    assert.strictEqual(S.roleClash('worker', 'crm'), false);
    assert.strictEqual(S.roleClash('crm', 'crm'), true);
    assert.strictEqual(S.roleClash('worker', 'worker'), true);
    assert.strictEqual(S.roleClash('crm', 'all'), true);
    assert.strictEqual(S.roleClash('worker', undefined), true, 'an older build with no role runs everything');
    assert.strictEqual(S.roleClash('all', 'worker'), true);
});
test('the worker stays awake only while it has work; the CRM always', () => {
    assert.strictEqual(S.stayAwake({ mode: 'always' }), true);
    assert.strictEqual(S.stayAwake({ mode: 'busy' }), false);
    assert.strictEqual(S.stayAwake({ mode: 'busy', jobs: 1 }), true);
    assert.strictEqual(S.stayAwake({ mode: 'busy', syncing: 1 }), true);
    assert.strictEqual(S.stayAwake({ mode: 'busy', reportsOn: true }), true, 'scheduled reports need it awake');
    assert.strictEqual(S.stayAwake({ mode: 'busy', metaaiOn: true }), true);
    assert.strictEqual(S.KEEP_AWAKE, 'always');
});
test('TOOLS_API_URL is an address and nothing else', () => {
    assert.strictEqual(S.cleanApiUrl('https://edgelead-worker.onrender.com/'), 'https://edgelead-worker.onrender.com');
    assert.strictEqual(S.cleanApiUrl(' https://tools.edgelead.online/api '), 'https://tools.edgelead.online');
    assert.strictEqual(S.cleanApiUrl(''), null);
    assert.strictEqual(S.cleanApiUrl('edgelead-worker.onrender.com'), null);
    assert.strictEqual(S.cleanApiUrl('javascript:alert(1)'), null);
    assert.strictEqual(S.cleanApiUrl('https://u:p@x.com'), null);
});
test('switching a background tool restarts the tools server, not the CRM', () => {
    const crm = read('src/25-crm.js');
    assert.match(crm, /const split = S\.ROLE === 'crm';/);
    assert.match(crm, /if \(metaChanged && !split && process\.env\.RENDER\)/);
    assert.match(crm, /api: S\.ROLE === 'crm' \? S\.TOOLS_API_URL : null/);
    const rt = read('src/26-runtime.js');
    assert.match(rt, /if \(S\.ROLE === 'worker'\) \{\s*setInterval\(async \(\) => \{\s*const now = await S\.loadToolSwitch\(\)/);
});

// ---- two real processes ----
function boot(role, extra = {}) {
    const port = 30000 + Math.floor(Math.random() * 20000);
    const env = { ...process.env, PORT: String(port), PROCESS_ROLE: role, RENDER: '', SELF_URL: '', RENDER_EXTERNAL_URL: '', TOOLS_ENABLED: '', ...extra };
    const child = spawn(process.execPath, [__filename, '--serve'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
    const ready = new Promise((ok, no) => {
        const t = setTimeout(() => no(new Error('no boot in 15 s:\n' + out.slice(-800))), 15000);
        const check = () => { if (/"event":"boot"/.test(out)) { clearTimeout(t); ok(); } };
        child.stdout.on('data', check);
        child.on('exit', code => { clearTimeout(t); no(Object.assign(new Error('exited ' + code), { code, out })); });
    });
    return { port, child, ready, log: () => out };
}
function get(port, p, method = 'GET') {
    return new Promise((ok, no) => {
        const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: { 'Content-Type': 'application/json' } }, res => {
            let b = ''; res.on('data', d => { b += d; }); res.on('end', () => { let j = null; try { j = JSON.parse(b); } catch {} ok({ status: res.statusCode, body: j }); });
        });
        req.on('error', no); req.end(method === 'POST' ? '{}' : undefined);
    });
}
test('two processes: the CRM and the worker each answer their own and point at the other', async () => {
    const crm = boot('crm', { TOOLS_API_URL: 'https://edgelead-worker.onrender.com' });
    const worker = boot('worker');
    try {
        await Promise.all([crm.ready, worker.ready]);
        const h1 = await get(crm.port, '/api/health'), h2 = await get(worker.port, '/api/health');
        assert.strictEqual(h1.body.role, 'crm'); assert.strictEqual(h1.body.toolsServer, true);
        assert.strictEqual(h2.body.role, 'worker');
        const tool = await get(crm.port, '/api/run-campaign', 'POST');
        assert.strictEqual(tool.status, 421); assert.strictEqual(tool.body.api, 'https://edgelead-worker.onrender.com');
        const crmOnWorker = await get(worker.port, '/api/crm/console');
        assert.strictEqual(crmOnWorker.status, 421); assert.strictEqual(crmOnWorker.body.server, 'crm');
        // their own paths go on to sign-in (no token here), not 421
        assert.notStrictEqual((await get(crm.port, '/api/crm/console')).status, 421);
        assert.notStrictEqual((await get(worker.port, '/api/run-campaign', 'POST')).status, 421);
        assert.match(crm.log(), /role: crm/); assert.match(worker.log(), /role: worker/);
        assert.match(crm.log(), /"keepAwake":"always"/); assert.match(worker.log(), /"keepAwake":"busy"/);
    } finally { crm.child.kill(); worker.child.kill(); }
});
test('a typo in PROCESS_ROLE stops the process instead of guessing', async () => {
    const p = boot('wroker');
    const err = await p.ready.then(() => null, e => e);
    p.child.kill();
    assert.ok(err && err.code === 1, 'exit code ' + (err && err.code));
    assert.match(err.out, /bad_process_role/);
});

(async () => {
    console.log('phase 96 :: one code base, two servers');
    for (const [name, fn] of tests) {
        try { await fn(); passed++; console.log('  ok  ' + name); }
        catch (e) { console.log('  FAIL ' + name + '\n       ' + (e && e.stack || e).toString().split('\n').slice(0, 6).join('\n       ')); process.exitCode = 1; }
    }
    console.log(`\n${passed} passed${passed === tests.length ? '' : `, ${tests.length - passed} failed`}`);
    process.exit(process.exitCode || 0);
})();
