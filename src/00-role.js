/**
 * The server's role (phase 96): one code base, run as two Render services, so that heavy tool work never slows the CRM.
 *
 *   PROCESS_ROLE=crm      the CRM, Calls, the Dialer and Twilio, email campaigns, the leads map, Front end, Admin.
 *   PROCESS_ROLE=worker   the social media tools (Lead Finder, Instagram and Facebook reports, Facebook groups, the
 *                         content plan, Edge Meta AI), the job engine they run on, and their background work:
 *                         scheduled reports, the daily Meta read, the XpulseAI sync, picking interrupted runs back up.
 *   not set               everything in one process, exactly as before phase 96.
 *
 * Both load every part, so every helper exists in both; what differs is which API paths each one answers and which
 * clocks it starts. A path the other server owns answers 421 with `code: 'wrong_server'` (and, on the CRM, the tools
 * server's address), before auth or any handler runs: a tool job can never start on the CRM by mistake.
 *
 * Plain functions, so tests/phase96.test.js checks them without a server.
 */
'use strict';
const S = require('./shared');
Object.assign(S, { parseRole, pathOwner, serves, backgroundFor, roleClash, stayAwake, cleanApiUrl, makeRoleGate });

/** PROCESS_ROLE as people type it. Anything else is an error: the process refuses to start rather than guess. */
function parseRole(v) {
    const s = String(v == null ? '' : v).trim().toLowerCase();
    if (!s || s === 'all') return { role: 'all', error: null };
    if (s === 'crm') return { role: 'crm', error: null };
    if (s === 'worker' || s === 'tools') return { role: 'worker', error: null };
    return { role: 'all', error: `PROCESS_ROLE is "${String(v).trim()}". It must be crm, worker, or not set.` };
}

/** Paths the worker owns besides the tools' own (S.toolForPath): the job engine and the runs that start jobs. */
const WORKER_PATHS = ['/api/job', '/api/jobs', '/api/tools/jobs', '/api/budget', '/api/actor-status', '/api/meta/sync', '/api/meta/daily-sync'];
const WORKER_MATCH = [/^\/api\/clients\/[^/]+\/competitors\/discover$/];
/** Paths only the CRM answers: their state lives in the CRM process (the phone line, the sender's clock, the console). */
const CRM_PATHS = ['/api/crm', '/api/phone', '/api/site'];
const under = (p, list) => list.some(pre => p === pre || p.startsWith(pre + '/'));

/** Which server owns an API path: 'worker', 'crm', or null when both answer it. */
function pathOwner(p, toolForPath = S.toolForPath) {
    const path = String(p || '').split('?')[0];
    if (under(path, CRM_PATHS)) return 'crm';
    if (under(path, WORKER_PATHS) || WORKER_MATCH.some(re => re.test(path))) return 'worker';
    if (toolForPath && toolForPath(path)) return 'worker';
    return null;
}
function serves(role, owner) { return role === 'all' || !owner || owner === role; }

/** The clocks each role starts. */
function backgroundFor(role) {
    const crm = role !== 'worker', tools = role !== 'crm';
    return {
        jobs: tools,         // sweep stale jobs (and resume them), stale reservations, revive Apify keys
        schedules: tools,    // scheduled reports, the daily Meta read, the XpulseAI sync
        campaigns: crm,      // email campaigns' sender
        geocode: crm         // the leads map fills in places
    };
}

/** Two live processes clash when they would both run the same clocks. A heartbeat with no role is an older build: all. */
function roleClash(mine, theirs) {
    const a = mine || 'all', b = theirs || 'all';
    return a === 'all' || b === 'all' || a === b;
}

/**
 * Whether to ping ourselves awake this round. The CRM (and a single server) always does, as since phase 64: it
 * answers calls. The worker only while it has work, so a worker on Render's free plan sleeps when idle and does not
 * use up the free hours the CRM may need. Scheduled reports and Edge Meta AI need it awake, so they count as work.
 */
function stayAwake({ mode, jobs = 0, syncing = 0, reportsOn = false, metaaiOn = false }) {
    if (mode === 'always') return true;
    return jobs > 0 || syncing > 0 || reportsOn || metaaiOn;
}

/** TOOLS_API_URL: an http(s) address with no path or trailing slash, or null. */
function cleanApiUrl(v) {
    const s = String(v || '').trim();
    if (!s) return null;
    let u;
    try { u = new URL(s); } catch { return null; }
    if (!/^https?:$/.test(u.protocol) || u.username || u.password) return null;
    return u.origin;
}

/** The gate: answers 421 for a path the other server owns, before anything else runs. */
function makeRoleGate(role, toolsApi) {
    return function roleGate(req, res, next) {
        if (role === 'all') return next();
        const p = req.path.startsWith('/api') ? req.path : '/api' + req.path;
        const owner = pathOwner(p);
        if (serves(role, owner)) return next();
        return res.status(421).json(owner === 'worker'
            ? { error: toolsApi ? 'The social media tools run on the tools server.' : 'The tools server is not set up yet. The owner sets TOOLS_API_URL on the CRM\'s Render service.',
                code: 'wrong_server', server: 'worker', api: toolsApi || null }
            : { error: 'This runs on the CRM server.', code: 'wrong_server', server: 'crm', api: null });
    };
}

// ---- this process ----
const parsed = parseRole(process.env.PROCESS_ROLE);
const ROLE = parsed.role;
S.ROLE = ROLE;
S.ROLE_ERROR = parsed.error;
const TOOLS_API_URL = cleanApiUrl(process.env.TOOLS_API_URL);
S.TOOLS_API_URL = TOOLS_API_URL;
S.TOOLS_API_URL_BAD = !!String(process.env.TOOLS_API_URL || '').trim() && !TOOLS_API_URL;
const KEEP_AWAKE = (() => { const v = String(process.env.KEEP_AWAKE || '').trim().toLowerCase(); return v === 'always' || v === 'busy' ? v : (ROLE === 'worker' ? 'busy' : 'always'); })();
S.KEEP_AWAKE = KEEP_AWAKE;
S.BACKGROUND = backgroundFor(ROLE);
S.roleGate = makeRoleGate(ROLE, TOOLS_API_URL);
