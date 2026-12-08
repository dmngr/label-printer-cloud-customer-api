import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { panelOffice, officePath, pilot } = require("../dist/lib/panel-office");
const { PanelOfficeDirectory } = require("../dist/storage/panel-office");
const now = 1800000000;
const bearer = `office2.${now + 280}.${"Y".repeat(43)}`;
const request = `office2.${now + 280}.` + createHash("sha256").update(bearer).digest("hex");
const generation = "985ee7fd-18af-482d-9f22-812e61bf6e8f";
function setup() {
  const approval = { request, user: "test-person", expires: now + 650 };
  const offer = {
    installationId: pilot.installation,
    serverId: pilot.server,
    hostname: pilot.hostname,
    storeCode: pilot.store,
    generation,
    expiresAt: now + 75,
  };
  const device = {
    deviceCode: "installation-" + pilot.installation,
    installationId: pilot.installation,
    storeId: "crats",
    storeCode: pilot.store,
    hostName: pilot.hostname,
    appVersion: "1.0.139",
    printers: [{ name: "OCBP-401DT" }],
    lastSeenAtUtc: new Date(now * 1000).toISOString(),
    printersReportedAtUtc: new Date(now * 1000).toISOString(),
  };
  let receipt = "unsent",
    submitted = 0,
    connected = 0;
  const db = {
    approval: async r => (r === request ? approval : undefined),
    offer: async () => offer,
    requested: async () => false,
    connect: async () => {
      connected++;
      return true;
    },
  };
  const actions = {
    device: async () => null,
    status: async () => ({ status: 200, body: { status: receipt } }),
    print: async (g, d, job) => {
      assert.equal(g.installation, pilot.installation);
      assert.equal(job.printerName, "OCBP-401DT");
      assert.equal(job.templateCode, "CRATS-ARISTOTELOUS-PRODUCT-55X25-R1");
      submitted++;
      receipt = "accepted";
      return { status: 200, body: { status: receipt } };
    },
  };
  const call = (method, suffix, input) => panelOffice(method, officePath + suffix, bearer, input, db, actions, now);
  return { db, actions, call, offer, approval, device, submitted: () => submitted, connected: () => connected };
}
test("a Panel-authorized office gets only the pinned store and installation", async () => {
  const f = setup();
  assert.equal((await f.call("GET", "")).body.store, "193624");
  assert.equal((await f.call("GET", "/preview")).body.generation, generation);
  assert.equal((await f.call("POST", "/connect", JSON.stringify({ generation, store: "303985" }))).status, 400);
  assert.equal((await f.call("POST", "/connect", JSON.stringify({ generation }))).body.status, "requested");
  assert.equal(f.connected(), 1);
  f.offer.storeCode = "303985";
  assert.equal((await f.call("POST", "/connect", JSON.stringify({ generation }))).status, 409);
  assert.equal(f.connected(), 1);
  for (const path of ["/api/v1/me/groups", "/api/v1/technician/assign", "/api/v1/me/devices"])
    assert.equal((await panelOffice("GET", path, bearer, undefined, f.db, f.actions, now)).status, 403);
  f.db.approval = async () => undefined;
  assert.equal((await f.call("GET", "")).status, 401);
});
test("only the exact live OCOM can receive the bounded one-copy test", async () => {
  const f = setup();
  f.actions.device = async () => f.device;
  const call = () => f.call("POST", "/test-print");
  f.device.appVersion = "1.0.138";
  assert.equal((await call()).status, 409);
  f.device.appVersion = "1.0.139";
  f.device.storeCode = "303985";
  assert.equal((await call()).status, 409);
  f.device.storeCode = pilot.store;
  assert.equal((await f.call("POST", "/test-print", '{"quantity":2}')).status, 400);
  assert.equal(f.submitted(), 0);
  assert.equal((await call()).body.status, "accepted");
  assert.equal((await call()).body.status, "accepted");
  assert.equal(f.submitted(), 1);
  f.approval.expires = now;
  assert.equal((await call()).status, 401);
});
test("print and consent transaction fence rechecks the exact session, live Panel role and non-POS status", () => {
  const directory = new PanelOfficeDirectory("enrollments", { offer: async () => undefined });
  const [office, panel] = directory.conditions(setup().approval).map(c => c.ConditionCheck);
  assert.equal(office.Key.Office.S, "DM-SOFT#193624");
  assert.equal(office.Key.RequestId.S, request);
  assert.match(office.ConditionExpression, /attribute_not_exists\(RevokedAt\)/);
  assert.equal(office.ExpressionAttributeValues[":i"].S, pilot.installation);
  assert.match(office.ConditionExpression, /SessionUntil>:now/);
  assert.equal(panel.TableName, "paneldelivery_users");
  assert.deepEqual(panel.Key, { group: { S: "crats" }, user_id: { S: "test-person" } });
  assert.match(panel.ConditionExpression, /superadmin=:yes/);
  assert.match(panel.ConditionExpression, /pos=:no/);
});
