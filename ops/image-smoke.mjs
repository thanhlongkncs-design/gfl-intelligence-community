/** Disposable production-image proof. Never targets a deployed or real-customer database. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { Pool } from "pg";
import bcrypt from "bcryptjs";
const url = new URL(process.env.TEST_DATABASE_URL || "");
assert.ok(
  url.pathname.endsWith("_test") &&
    ["127.0.0.1", "localhost"].includes(url.hostname),
  "Only loopback disposable TEST databases are supported",
);
const container = process.env.PG_TEST_CONTAINER;
assert.ok(container, "PG_TEST_CONTAINER is required");
const directory = mkdtempSync(join(tmpdir(), "gfl-image-")),
  name = "gfl-b5-smoke-" + randomUUID();
const secret = "synthetic-container-session-secret-only-32chars";
const staff = {
  id: randomUUID(),
  email: `image-${randomUUID()}@gfl.test`,
  password: randomUUID(),
};
const pool = new Pool({ connectionString: url.toString() });
writeFileSync(join(directory, "test_staff"), JSON.stringify(staff), {
  mode: 0o444,
});
writeFileSync(join(directory, "database_url"), url.toString(), { mode: 0o444 });
writeFileSync(join(directory, "session_secret"), secret, { mode: 0o444 });
const docker = (args) =>
  execFileSync("docker", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
try {
  // Integration tests may reset the shared disposable TEST schema. Image smoke must
  // explicitly seed its own canonical fixtures instead of relying on test order.
  // This runs on the CI host, NOT inside the production image, and only after the
  // loopback *_test database guard above.
  execFileSync("npm", ["run", "db:seed"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      DATABASE_URL: url.toString(),
      GFL_DATA_MODE: "TEST",
      NODE_ENV: "test",
    },
  });
  await pool.query(
    "INSERT INTO gfl_users(id,email,password_hash) VALUES($1,$2,$3)",
    [staff.id, staff.email, await bcrypt.hash(staff.password, 12)],
  );
  docker([
    "run",
    "-d",
    "--init",
    "--name",
    name,
    "--network",
    "container:" + container,
    "--read-only",
    "--tmpfs",
    "/tmp",
    "--mount",
    `type=bind,src=${join(directory, "database_url")},dst=/run/secrets/database_url,readonly`,
    "--mount",
    `type=bind,src=${join(directory, "session_secret")},dst=/run/secrets/session_secret,readonly`,
    "--mount",
    `type=bind,src=${join(directory, "test_staff")},dst=/run/secrets/test_staff,readonly`,
    "-e",
    "GFL_APP_MODE=operational",
    "-e",
    "GFL_DATA_MODE=TEST",
    "-e",
    "APP_ORIGIN=https://pilot.gfl.test",
    "-e",
    "TRUST_PROXY=1",
    "-e",
    "DATABASE_URL_FILE=/run/secrets/database_url",
    "-e",
    "SESSION_SECRET_FILE=/run/secrets/session_secret",
    "-e",
    "HAPAG_LLOYD_INTEGRATION_MODE=MOCK",
    "-e",
    "HAPAG_LLOYD_SCHEDULES_MODE=MOCK",
    "-e",
    "HAPAG_LLOYD_PRICES_MODE=MOCK",
    process.env.GFL_TEST_IMAGE || "gfl-intelligence:b5",
  ]);
  // The only HTTP traffic is inside the disposable database container's namespace.
  const script = `import assert from 'node:assert/strict';
  assert.notEqual(process.getuid(),0);
  let response;
  for(let i=0;i<100;i++){try{response=await fetch('http://127.0.0.1:3000/api/ready');if(response.ok)break;}catch{}await new Promise(r=>setTimeout(r,100));}
  assert.equal(response?.status,200);
  const home=await fetch('http://127.0.0.1:3000/');assert.equal(home.status,200);const html=await home.text();
  const asset=/src="([^\"]*\\/assets\\/[^\"]+\\.js)"/.exec(html)[1];assert.equal((await fetch('http://127.0.0.1:3000'+asset)).status,200);
  const session=await fetch('http://127.0.0.1:3000/api/auth/session',{headers:{'X-Forwarded-Proto':'https'}});assert.equal(session.status,200);assert.match(session.headers.get('set-cookie'),/__Host-gfl.sid=.*Secure/);
  assert.equal((await fetch('http://127.0.0.1:3000/api/operations/diagnostics')).status,401);
  const fs=await import('node:fs/promises');
  for(const path of ['/app/seed-data','/app/tests','/app/integration','/app/e2e'])await assert.rejects(fs.stat(path));
  const user=JSON.parse(await fs.readFile('/run/secrets/test_staff','utf8'));
  const initial=await session.json();let cookie=session.headers.get('set-cookie').split(';')[0];
  const login=await fetch('http://127.0.0.1:3000/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json',Cookie:cookie,Origin:'https://pilot.gfl.test','X-Forwarded-Proto':'https','X-CSRF-Token':initial.csrfToken},body:JSON.stringify({email:user.email,password:user.password})});
  assert.equal(login.status,200);cookie=login.headers.get('set-cookie').split(';')[0];const authenticated=await login.json();
  const headers={Cookie:cookie,Origin:'https://pilot.gfl.test','X-Forwarded-Proto':'https','X-CSRF-Token':authenticated.csrfToken,'Content-Type':'application/json'};
  const locations=await fetch('http://127.0.0.1:3000/api/reference/locations?q=VNCOP',{headers});assert.equal(locations.status,200);
  const reference=await locations.json();assert.equal(reference.source,'GFL_CUSTOMS_REFERENCE');assert.ok(reference.items.length<=20);assert.deepEqual(reference.items[0],{code:'VNCOP',displayName:'CANG CONT. QT CAIMEP'});
  const customs=await fetch('http://127.0.0.1:3000/api/reference/locations?q=vnnrnl',{headers}).then(r=>r.json());assert.ok(customs.items.some(r=>r.code==='VNNRNl'));
  console.log('Production customs reference file/search and original codes/names passed.');
  const requests=await fetch('http://127.0.0.1:3000/api/operations/requests',{headers}).then(r=>r.json());
  // This is an isolated TEST proof: select its known complete seed, not a random
  // newer RFQ that may legitimately lack dates. All filters still come from PostgreSQL.
  const rfq=requests.find(r=>r.fixtureOrigin==='smart-requests:rfq:REQ-2026-104');
  assert.ok(rfq,'The complete canonical TEST RFQ must be seeded before image verification');
  assert.match(rfq.extracted.etdFrom,/^\\d{4}-\\d{2}-\\d{2}$/);
  assert.match(rfq.extracted.etdTo,/^\\d{4}-\\d{2}-\\d{2}$/);
  const filters={polCode:rfq.extracted.originLocode,podCode:rfq.extracted.destinationLocode,etdFrom:rfq.extracted.etdFrom,etdTo:rfq.extracted.etdTo,latestEta:rfq.extracted.latestEta,equipmentType:rfq.extracted.equipment,containerQuantity:Number(rfq.extracted.quantity),...(rfq.extracted.cargoWeightKg?{cargoGrossWeightKg:Number(rfq.extracted.cargoWeightKg)}:{}),serviceMode:rfq.extracted.serviceMode,priority:rfq.extracted.priority};
  const search=await fetch('http://127.0.0.1:3000/api/carriers/search',{method:'POST',headers,body:JSON.stringify({filters,rfqId:rfq.id,rfqVersion:rfq.version})});assert.equal(search.status,200);const results=await search.json();assert.ok(results.schedules.length);assert.ok(results.provenanceId);assert.ok(results.offers.every(o=>o.sourceMode==='MOCK'));
  console.log('Authenticated production PostgreSQL search without seed/test files passed.');
  try{await import('node:fs/promises').then(fs=>fs.writeFile('/app/unexpected-write','x'));throw Error('root filesystem writable');}catch(e){assert.ok(e.code==='EROFS'||e.code==='EACCES');}
  console.log('Image startup/assets/secure session/authorization/non-root/read-only checks passed.');`;
  console.log(
    docker(["exec", name, "node", "--input-type=module", "-e", script]).trim(),
  );
  docker(["stop", "--time", "15", name]);
  assert.equal(
    docker(["inspect", "--format", "{{.State.ExitCode}}", name]).trim(),
    "0",
  );
  const logs = docker(["logs", name]);
  assert.match(logs, /runtime.stopped/);
  assert.ok(!logs.includes(secret));
  assert.ok(!logs.includes(staff.password));
  assert.ok(!logs.includes(staff.email));
  assert.ok(!logs.includes(decodeURIComponent(url.password)));
  console.log("Image SIGTERM drain and redacted logs passed.");
} finally {
  try {
    docker(["rm", "-f", name]);
  } catch {}
  await pool.query("UPDATE gfl_users SET active=false WHERE id=$1", [staff.id]);
  await pool.query("DELETE FROM gfl_sessions WHERE sess->>'userId'=$1", [
    staff.id,
  ]);
  await pool.end();
  rmSync(directory, { recursive: true, force: true });
}
