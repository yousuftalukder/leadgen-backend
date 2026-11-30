# Phase 96: two servers, the CRM and the tools server

No SQL. Merging this changes nothing by itself: with `PROCESS_ROLE` not set, the server runs everything, as before.
The split happens when you set it in Render (below), and it is undone by deleting that one setting.

## What each server does

| `PROCESS_ROLE` | Answers | Runs in the background |
| --- | --- | --- |
| `crm` | The CRM, Calls, the Dialer, Twilio, email campaigns, Front end, Admin, sign-in | The campaign sender, the leads map filling in places |
| `worker` | The social media tools: Lead Finder, Instagram and Facebook reports, Facebook groups, the content plan, Edge Meta AI, and their runs | Picking interrupted runs back up, scheduled reports, the daily Meta read, the Edge Meta AI sync |
| not set | Everything | Everything (as before phase 96) |

- A request that reaches the wrong server is refused before anything runs: the CRM answers the tools' addresses with
  `421 wrong_server` and the tools server's address, and the tools server answers the CRM's the same way. A tool run
  can never start on the CRM.
- The Tools page (`/tools`) asks the CRM where the tools server is, sends the tools' work there, and sends "Add to CRM"
  to the CRM. Nothing changes for people: same address, same sign-in.
- Email campaigns stay on the CRM, so they keep sending if the tools server sleeps or restarts.
- The tools server stays awake only while it has work: a run in progress, or Instagram and Facebook reports or Edge
  Meta AI switched on (their scheduled runs need it awake). The rest of the time it can sleep. Opening the Tools page
  wakes it, and the page says "Waking the tools server" if that takes a moment.
- Switching a background tool in Admin → Tools no longer restarts the CRM. The tools server notices within a minute
  and restarts itself.
- Owner changes made in the CRM (a person switched off, a tool given or taken away, a tool unlocked) reach the tools
  server within a minute.
- If two servers with the same role run at once, the alert says so. A CRM and a tools server side by side are expected.
- A typo in `PROCESS_ROLE` stops that deploy (Render keeps the previous one running) rather than guessing, because
  a wrong guess could start a second campaign sender.

## Before you start: the plans

Calls ring through the CRM, so the CRM must always be on. Render's free plan gives **750 free hours a month for the whole
account**. An always-on CRM on the free plan uses about 744 of them. A second free service would use up the rest,
and Render then suspends the free services, **the CRM included**, until the month ends.

So, in Render → each service → **Settings → Instance type**:
- **CRM: Starter** (or above). Always on, and its hours are not free hours.
- **Tools server: Free** is fine while the tools are used now and then. It sleeps when idle, and opening the Tools after
  a quiet spell takes up to a minute. Move it to **Starter** once scheduled reports or prospecting run every day.

If the CRM is on the free plan today, move it to Starter first, or keep everything on one server for now (leave
`PROCESS_ROLE` unset).

## Steps in Render

**1. The variables the tools server needs, in one group**
- Dashboard → **Environment Groups** → **New Environment Group**, name it `edgelead-tools`.
- Copy into it every variable from your current service's **Environment** tab, **except** `TWILIO_…`, `PHONE_…`,
  `SITE_…` and `PORT`. (Those are the CRM's.)
- `APP_ENCRYPTION_KEY` must be exactly the same as on the CRM, or the tools server cannot read the saved Apify, AI and
  Meta keys.
- Leave the CRM's own variables as they are. When you change a shared key later, change it in both places.

**2. Create the tools server**
- **New → Web Service**, the same repository `yousuftalukder/leadgen-backend`, branch `main`.
- Name `edgelead-worker`, the **same region** as your current service.
- Build command: the same as the current service (Settings → Build & Deploy). Start command: `npm start`.
- Instance type: see above.
- Environment: link the group `edgelead-tools`, then add `PROCESS_ROLE` = `worker`.
- Health check path: `/api/health`.
- Create it. When it is live, open `https://<its address>/api/health`: it shows `"role":"worker"`. Copy its address,
  for example `https://edgelead-worker.onrender.com`.

**3. Make the current service the CRM**
- Your current service (`leadgen-backend-1-mgzc`) → **Environment** → add:
  - `PROCESS_ROLE` = `crm`
  - `TOOLS_API_URL` = the tools server's address from step 2 (no slash at the end needed).
- Save. It redeploys by itself.

Between steps 2 and 3 both servers run the tools' background work for a few minutes. Nothing runs twice (scheduled runs
and syncs claim their work in the database first), but the "two server instances" alert may arrive once. Ignore it.

**4. Check**
- `https://leadgen-backend-1-mgzc.onrender.com/api/health` shows `"role":"crm"` and `"toolsServer":true`.
- The CRM: the Overview, Leads, Calls and a test call work as before.
- The Tools (when a tool is unlocked in Admin → Tools): run a small Lead Finder search. It starts, finishes, and
  "Add to CRM" puts the account in Leads.
- Render → each service → **Logs** shows its role at start-up: `role: crm` and `role: worker`.

**To undo:** delete `PROCESS_ROLE` from the CRM service (it runs everything again, as today), then suspend the tools
server.

## Settings

| Variable | Where | What |
| --- | --- | --- |
| `PROCESS_ROLE` | both | `crm` or `worker`. Not set: everything in one server. |
| `TOOLS_API_URL` | CRM | The tools server's address. Without it, the CRM refuses the tools and says the tools server is not set up. |
| `KEEP_AWAKE` | optional | `always` (the CRM's default) or `busy` (the tools server's default: awake only while it has work). |

## Also fixed

- **The Tools page's Lead Finder layout.** Since phase 92, the Dialer's resize handle style (`.split`) also matched the
  Lead Finder's two-column layout, which shrank the results to a sliver. The handle style now applies only to the
  handles. It did not show because the Tools are locked.

## Files

- `src/00-role.js` (new): the role, which server owns which path, the gate, the clocks per role, staying awake.
- `src/01-core.js`: the gate, before the tools switch and every route.
- `src/26-runtime.js`: each role starts only its own clocks; the heartbeat carries the role; the tools server watches
  the switch; a bad role stops the deploy; preflight warns about a missing `TOOLS_API_URL`.
- `src/25-crm.js`: `/api/tools/me` says where the tools run; switching a background tool restarts the tools server,
  not the CRM.
- `src/07-system-and-admin.js`: `/api/health` shows the role.
- `frontend/app/tools.js`: tool calls to the tools server, "Add to CRM" to the CRM, wakes the tools server on open.
- `frontend/app/app.css`: the resize handle style, handles only.
- `tests/phase96.test.js`: the roles, the paths, every route that starts a run belongs to the tools server, the pages
  call the right server, the clocks per role, and two real processes started as each role.
