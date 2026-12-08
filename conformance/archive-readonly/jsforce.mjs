#!/usr/bin/env node
// archive-readonly, jsforce leg: against an archive org, query and describe work, and create / update / delete
// are refused with INSERT_UPDATE_DELETE_NOT_ALLOWED_DURING_MAINTENANCE, with exactly one HTTP request per refused call
// (the SDK must not retry). A counting proxy in front of orglet makes the request count observable. One PASS/FAIL line
// per check; exit 1 on any FAIL, 2 when the jsforce build is missing.
//
// Usage: BASE_URL=http://localhost:8095 node jsforce.mjs   (after prepare.mjs and an `orglet up` on that archive org)
// Env: BASE_URL (default http://localhost:8081), ORGLET_USERNAME (admin@orglet.local), ORGLET_PASSWORD (x),
//      API_VERSION (59.0). Needs Node 22 and the jsforce build that ../jsforce/run.sh leaves in ../jsforce/.cache/jsforce.
import { createRequire } from 'node:module';
import { createServer, request as httpRequest } from 'node:http';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const BASE = process.env.BASE_URL || 'http://localhost:8081';
const USERNAME = process.env.ORGLET_USERNAME || 'admin@orglet.local';
const PASSWORD = process.env.ORGLET_PASSWORD || 'x';
const API_VERSION = process.env.API_VERSION || '59.0';
const CODE = 'INSERT_UPDATE_DELETE_NOT_ALLOWED_DURING_MAINTENANCE';
const ARCHIVED_ID = '001000000000001AAA';
const EXPECTED = 5;
const JSFORCE = join(HERE, '..', 'jsforce', '.cache', 'jsforce');

if (!existsSync(join(JSFORCE, 'package.json'))) {
  console.error(`jsforce build not found at ${JSFORCE}; run conformance/jsforce/run.sh once to clone and build it`);
  process.exit(2);
}
const jsforce = createRequire(import.meta.url)(JSFORCE);

// Counting proxy: forwards every request to BASE and counts it by "METHOD /path".
const counts = new Map();
const target = new URL(BASE);
const proxy = createServer((req, res) => {
  const key = `${req.method} ${new URL(req.url, BASE).pathname}`;
  counts.set(key, (counts.get(key) ?? 0) + 1);
  const up = httpRequest({ host: target.hostname, port: target.port, path: req.url, method: req.method, headers: req.headers }, (r) => {
    res.writeHead(r.statusCode ?? 502, r.headers);
    r.pipe(res);
  });
  up.on('error', (err) => { res.writeHead(502); res.end(String(err)); });
  req.pipe(up);
});
await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
const PROXY = `http://127.0.0.1:${proxy.address().port}`;

const results = [];
try {
  const login = await fetch(`${PROXY}/services/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'password', username: USERNAME, password: PASSWORD }),
  });
  if (!login.ok) throw new Error(`login failed: HTTP ${login.status} ${await login.text()}`);
  const { access_token: accessToken } = await login.json();
  const conn = new jsforce.Connection({ instanceUrl: PROXY, accessToken, version: API_VERSION });

  const check = async (name, fn) => {
    try {
      const [ok, detail] = await fn();
      results.push(ok);
      console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
    } catch (err) {
      results.push(false);
      console.log(`FAIL ${name} ${err?.name ?? 'Error'}: ${err?.message ?? String(err)}`);
    }
  };

  // The refused call must surface the code (as a rejection or in a single-record failure result) and cost one request.
  const refused = async (key, call) => {
    const before = counts.get(key) ?? 0;
    let outcome;
    try {
      outcome = { resolved: await call() };
    } catch (err) {
      outcome = { errorCode: err.errorCode, message: err.message };
    }
    const requests = (counts.get(key) ?? 0) - before;
    const text = JSON.stringify(outcome);
    const ok = text.includes(CODE) && !(outcome.resolved && outcome.resolved.success === true) && requests === 1;
    return [ok, { requests, ...outcome }];
  };

  const sobjectPath = `/services/data/v${API_VERSION}/sobjects/Account`;
  await check('query-works', async () => {
    const r = await conn.query('SELECT Id, Name FROM Account');
    return [r.records.length === 1 && r.records[0].Name === 'Archived Co' && r.records[0].Id === ARCHIVED_ID, r.records.map((x) => x.Name)];
  });
  await check('describe-works', async () => {
    const d = await conn.sobject('Account').describe();
    return [Array.isArray(d.fields) && d.fields.length > 0, { fields: d.fields.length }];
  });
  await check('create-refused', () => refused(`POST ${sobjectPath}`, () => conn.sobject('Account').create({ Name: 'x' })));
  await check('update-refused', () => refused(`PATCH ${sobjectPath}/${ARCHIVED_ID}`, () => conn.sobject('Account').update({ Id: ARCHIVED_ID, Name: 'y' })));
  await check('delete-refused', () => refused(`DELETE ${sobjectPath}/${ARCHIVED_ID}`, () => conn.sobject('Account').destroy(ARCHIVED_ID)));
} catch (err) {
  console.log(`FAIL setup ${err?.name ?? 'Error'}: ${err?.message ?? String(err)}`);
  results.push(false);
} finally {
  await new Promise((resolve) => { proxy.close(resolve); proxy.closeAllConnections?.(); });
}

const passed = results.filter(Boolean).length;
console.log(`jsforce: ${passed}/${EXPECTED} passed`);
process.exit(passed === EXPECTED && results.length === EXPECTED ? 0 : 1);
