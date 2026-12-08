import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { createRequire } from "node:module";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { technicianCommand } from "./technician.mjs";
const require = createRequire(import.meta.url);
const { FakeDynamo } = require("../dist/test/fake-dynamo");
const db = new FakeDynamo();
const restore = db.install();
const { handler } = require("../dist/handlers/customer-api");
const { templateFingerprint } = require("../dist/lib/shared-print-request");
const { redactDeep } = require("../dist/lib/handled-errors");
test.after(restore);
const table = "DMLabelPrinterCloudEnrollments",
  owner = "a".repeat(43),
  hash = createHash("sha256").update(owner).digest("hex");
const issuer = "https://fixture.cloudflareaccess.com",
  aud = "a".repeat(64),
  adminAud = "b".repeat(64);
const t = { group: "fixture", store: "store1", server: "kds-2", hostname: "kds-2", installation: randomUUID() };
const gen = randomUUID(),
  now = Math.floor(Date.now() / 1000);
const { privateKey, publicKey } = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(publicKey)), kid: "fixture", alg: "RS256", use: "sig" };
const jwt = (overrides = {}, key = privateKey) =>
  new SignJWT({ iss: issuer, aud, iat: now, exp: now + 3600, sub: "workforce-user", email: "tech@example.invalid", type: "app", ...overrides })
    .setProtectedHeader({ alg: "RS256", kid: "fixture" })
    .sign(key);
const token = await jwt(),
  admin = await jwt({ aud: adminAud, sub: "admin" }),
  other = await jwt({ sub: "other" });
const ticket = async (action, body, access = token, member) => {
  const event = {
    rawPath: "/api/v1/technician/" + action,
    requestContext: { http: { method: "POST" } },
    headers: { authorization: "Bearer " + access, ...(member && { "x-label-ninja-group-authorization": "Bearer " + member }) },
    body: JSON.stringify(body),
  };
  const response = await handler(event, { awsRequestId: "fixture" });
  return { code: response.statusCode, body: JSON.parse(response.body) };
};
const env = {
  LABEL_TECHNICIAN_ACCESS_ISSUER: issuer,
  LABEL_TECHNICIAN_ACCESS_AUD: aud,
  LABEL_TECHNICIAN_ADMIN_AUD: adminAud,
  LABEL_TECHNICIAN_ACCESS_APP: "https://technicians.label.ninja",
  LABEL_TECHNICIAN_ADMIN_APP: "https://technician-admin.label.ninja",
  DM_LABEL_PRINTER_CLOUD_ENROLLMENTS_TABLE: table,
};
const av = S => ({ S });
function seedOffer() {
  db.seed(table, {
    PartitionKey: av("OFFER#fixture"),
    InstallationId: av(t.installation),
    Generation: av(gen),
    StoreCode: av(t.store),
    ServerId: av(t.server),
    ComputerName: av(t.hostname),
    ExpiresAt: { N: String(now + 240) },
  });
  db.seed("DMLabelPrinterCloudCustomerTokens", { TokenHash: av(hash), StoreIds: { SS: [t.group] } });
}
test("unconfigured technician discovery is available under the Lambda runtime defaults", async () => {
  for (const route of ["login", "management-login"]) {
    const response = await handler(
      { rawPath: "/api/v1/technician/" + route, headers: {}, requestContext: { http: { method: "GET" } } },
      { awsRequestId: "fixture" },
    );
    assert.equal(response.statusCode, 503);
    assert.deepEqual(JSON.parse(response.body), { error: "technician_access_unconfigured" });
  }
});
test("Cloud entry point authenticates signed human identity, bounds the store and checks the owner again", async tcase => {
  Object.assign(process.env, env);
  tcase.after(() => {
    for (const key of Object.keys(env)) delete process.env[key];
  });
  tcase.mock.method(globalThis, "fetch", async url => {
    assert.equal(String(url), issuer + "/cdn-cgi/access/certs");
    return Response.json({ keys: [jwk] });
  });
  const { body: who, code } = await ticket("identity", {});
  assert.equal(code, 200);
  const wrongKey = (await generateKeyPair("RS256")).privateKey;
  for (const invalid of [
    await jwt({ aud: adminAud }),
    await jwt({ iss: "https://other.invalid" }),
    await jwt({ exp: now - 1 }),
    await jwt({ type: "org" }),
    await jwt({ common_name: "service" }),
    await jwt({}, wrongKey),
  ])
    assert.equal((await ticket("identity", {}, invalid)).code, 401);
  const adminTarget = { ...t, subjectId: who.subjectId, allowTestPrint: true };
  seedOffer();
  assert.equal((await ticket("preview", t)).code, 403);
  assert.equal((await ticket("assign", adminTarget, token, owner)).code, 401);
  assert.equal((await ticket("assign", adminTarget, admin)).code, 403);
  assert.equal((await ticket("assign", { ...adminTarget, store: "other" }, admin, owner)).code, 409);
  assert.equal((await ticket("assign", adminTarget, admin, owner)).code, 200);
  for (const target of [
    { ...t, group: "other" },
    { ...t, store: "other" },
    { ...t, server: "other" },
    { ...t, installation: randomUUID() },
  ])
    assert.equal((await ticket("preview", target)).code, 403);
  assert.equal((await ticket("preview", t, other)).code, 403);
  const preview = await ticket("preview", t);
  assert.equal(preview.body.status, "available");
  assert.equal((await ticket("connect", { ...t, generation: randomUUID() })).code, 409);
  assert.equal((await ticket("connect", { ...t, generation: gen })).body.status, "requested");
  const c = db.table(table).get("CONSENT#fixture/" + t.installation);
  assert.equal(c.ParentMember.S, hash);
  assert.equal(c.MembershipHash, undefined);
  assert.equal(c.SubjectId.S, who.subjectId);
  assert.ok(Number(c.ExpiresAt.N) <= now + 3600);
  assert.equal((await ticket("preview", t)).body.status, "requested");
  assert.equal((await ticket("test-print", { ...t, job: {} })).code, 409);
  db.table("DMLabelPrinterCloudCustomerTokens").clear();
  assert.equal((await ticket("preview", t)).code, 403);
  seedOffer();
  const deviceCode = "installation-" + t.installation;
  const stamp = new Date().toISOString();
  db.seed("DMLabelPrinterCloudDevices", {
    DeviceCode: av(deviceCode),
    Group: av(t.group),
    StoreCode: av(t.store),
    InstallationId: av(t.installation),
    HostName: av(t.hostname),
    AppVersion: av("1.0.139"),
    LastSeenAtUtc: av(stamp),
    PrintersJson: av(JSON.stringify([{ name: "OCOM", isDefault: false }])),
    PrintersReportedAtUtc: av(stamp),
    PrintRequestProtocolVersion: { N: "1" },
  });
  assert.equal((await ticket("preview", t)).body.status, "online");
  const layout = '{"fields":[]}';
  db.seed("DMLabelPrinterCloudCatalogTemplates", {
    Id: { N: "4" },
    DeviceCode: av(deviceCode),
    Code: av("TEST"),
    CodeSortKey: av("TEST#0000000004"),
    Name: av("Test"),
    LayoutJson: av(layout),
    Width: { N: "55" },
    Height: { N: "25" },
    IsActive: { BOOL: true },
  });
  const job = {
    templateCode: "TEST",
    printerName: "OCOM",
    templateFingerprint: templateFingerprint(55, 25, layout),
    expiresAtUtc: new Date((now + 90) * 1000).toISOString().replace(".000Z", "Z"),
    fields: { header: "test" },
  };
  assert.equal((await ticket("test-print", { ...t, job: { ...job, printerName: "other" } })).code, 409);
  assert.equal((await ticket("test-print", { ...t, job: { ...job, quantity: 2 } })).code, 400);
  assert.equal((await ticket("test-print", { ...t, job: { ...job, templateFingerprint: "sha256:" + "0".repeat(64) } })).code, 409);
  // Withdraw the assignment after the HTTP read but before the atomic print write.
  const key = "TECH#fixture/" + t.store + "/" + who.subjectId;
  const old = db.table(table).get(key);
  const send = db.send.bind(db);
  const interception = tcase.mock.method(db, "send", async command => {
    if (command.input.TransactItems?.some(entry => entry.Put?.TableName === "DMLabelPrinterCloudDeviceCommands")) {
      db.table(table).delete(key);
    }
    return send(command);
  });
  assert.equal((await ticket("test-print", { ...t, job })).code, 409);
  assert.equal(db.table("DMLabelPrinterCloudDeviceCommands").size, 0);
  interception.mock.restore();
  db.table(table).set(key, old);
  const first = await ticket("test-print", { ...t, job });
  assert.equal(first.code, 200, JSON.stringify(first.body));
  assert.ok(first.body.id);
  const again = await ticket("test-print", { ...t, job });
  assert.equal(again.body.id, first.body.id);
  assert.equal(db.table("DMLabelPrinterCloudDeviceCommands").size, 1);
  assert.equal((await ticket("test-status", t)).body.id, first.body.id);
  assert.equal((await ticket("withdraw", { ...t, subjectId: who.subjectId }, admin, owner)).code, 200);
  assert.equal((await ticket("preview", t)).code, 403);
  assert.equal((await ticket("link", t, token, owner)).code, 200);
  assert.equal((await ticket("test-print", { ...t, job })).code, 403);
  assert.equal((await ticket("revoke", t)).code, 200);
  assert.equal((await ticket("link", { ...t, storeWide: true }, token, owner)).code, 400);
  assert.equal((await ticket("assign", { ...adminTarget, storeWide: true }, admin, owner)).code, 400);
  assert.equal((await ticket("assign", { ...adminTarget, storeWide: true, allowTestPrint: false }, admin, owner)).code, 200);
  assert.equal((await ticket("test-status", t)).code, 403);
  const second = { ...t, installation: randomUUID(), server: "kds-3", hostname: "kds-3" };
  const nextGen = randomUUID();
  db.seed(table, {
    PartitionKey: av("OFFER#fixture"),
    InstallationId: av(second.installation),
    Generation: av(nextGen),
    StoreCode: av(t.store),
    ServerId: av(second.server),
    ComputerName: av(second.hostname),
    ExpiresAt: { N: String(now + 240) },
  });
  assert.equal((await ticket("preview", { ...second, store: "outside" })).code, 403);
  assert.equal((await ticket("preview", { ...second, server: "outside" })).code, 409);
  assert.equal((await ticket("connect", { ...second, generation: nextGen })).code, 200);
  assert.equal(db.table(table).get("CONSENT#fixture/" + second.installation).GrantScope.S, "store");
  assert.equal((await ticket("withdraw", { ...t, subjectId: who.subjectId }, admin, owner)).code, 200);
  assert.equal((await ticket("preview", second)).code, 403);
});
test("CLI checks previous commissioning receipt and never resends an ambiguous submission", async () => {
  const actions = [];
  const request = async action => {
    actions.push(action);
    if (action === "test-status") return { status: "unsent" };
    throw Error("timeout");
  };
  await assert.rejects(technicianCommand("test-print", { ...t, job: {} }, request), /test-status/);
  assert.deepEqual(actions, ["test-status", "test-print"]);
  const existing = await technicianCommand("test-print", { ...t, job: {} }, async a => {
    assert.equal(a, "test-status");
    return { status: "completed", id: 12 };
  });
  assert.equal(existing.id, 12);
  assert.ok(!JSON.stringify(redactDeep({ "X-Label-Ninja-Group-Authorization": "sensitive" })).includes("sensitive"));
});

test("a manager can delegate restricted office access with fresh group authority and revoke it", async ctx => {
  Object.assign(process.env, env);
  ctx.after(() => {
    for (const key of Object.keys(env)) delete process.env[key];
  });
  ctx.mock.method(globalThis, "fetch", async url => {
    assert.equal(String(url), issuer + "/cdn-cgi/access/certs");
    return Response.json({ keys: [jwk] });
  });
  const approve = "approve-office-browser";
  const revoke = "revoke-office-browser";
  const nowSec = Math.floor(Date.now() / 1000);
  const deadline = nowSec + 290;
  const browser = "office1." + deadline + "." + "D".repeat(43);
  const request = "office1." + deadline + "." + createHash("sha256").update(browser).digest("hex");
  const input = { group: "crats", request };
  const signed = groups => jwt({ aud: adminAud, exp: nowSec + 110, oidc_fields: { label_ninja_browser_approval_groups: groups } });
  const manager = await signed(["crats"]);
  const info = async (bearer, method = "GET", path = "/api/v1/me/office-session") =>
    handler(
      {
        rawPath: path,
        headers: { authorization: "Bearer " + bearer },
        requestContext: { http: { method } },
      },
      { awsRequestId: "fixture" },
    );
  const groupToken = "DMLabelPrinterCloudCustomerTokens";
  const membership = stores => db.seed(groupToken, { TokenHash: av(hash), StoreIds: { SS: stores } });
  membership(["elsewhere"]);
  assert.equal((await ticket(approve, input, manager, owner)).code, 403);
  membership(["elsewhere", "crats"]);
  for (const invalid of [admin, token, await signed(["other"]), await signed("*"), await signed(["*"]), await signed([true, "crats"])])
    assert.equal((await ticket(approve, input, invalid, owner)).code, 401);
  assert.equal((await ticket(approve, input, manager)).code, 403);
  assert.equal((await ticket(approve, { ...input, group: "other" }, manager, owner)).code, 400);
  assert.equal((await ticket(approve, { ...input, request: request.replace(String(deadline), String(nowSec - 1)) }, manager, owner)).code, 400);
  assert.equal((await info(browser)).statusCode, 401);
  const approved = await ticket(approve, input, manager, owner);
  assert.deepEqual(approved.body, { status: "approved", group: "crats", expires: nowSec + 110 });
  assert.equal((await ticket(approve, input, manager, owner)).code, 403);
  assert.equal((await info(request)).statusCode, 401);
  assert.equal((await info(browser.replace(/D$/, "X"))).statusCode, 401);
  assert.equal((await info(browser)).headers["Cache-Control"], "no-store");
  assert.deepEqual(JSON.parse((await info(browser)).body), { group: "crats", expires: nowSec + 110 });
  assert.equal((await info(browser, "GET", "/api/v1/me/groups/elsewhere/enrollments")).statusCode, 403);
  assert.equal((await info(browser, "POST", "/api/v1/me/groups/crats/enrollments/" + randomUUID())).statusCode, 403);
  assert.equal((await ticket(approve, input, manager, browser)).code, 403);
  membership(["elsewhere"]);
  assert.equal((await info(browser)).statusCode, 401);
  membership(["crats"]);
  assert.equal((await ticket(revoke, input, manager, owner)).code, 200);
  assert.equal((await info(browser)).statusCode, 401);
  assert.equal((await ticket(approve, input, manager, owner)).code, 403);
});

test("office CLI only accepts manager credentials on a bounded non-interactive input", async () => {
  const { officeCredentials } = await import("./technician.mjs");
  const { Readable } = await import("node:stream");
  const fixture = { groupCredential: owner, managementAssertion: "abc.def.ghi" };
  assert.deepEqual(await officeCredentials(Readable.from([JSON.stringify(fixture)])), fixture);
  for (const input of ["", owner, "z".repeat(17001), "null", JSON.stringify({ ...fixture, managementAssertion: "" })])
    await assert.rejects(officeCredentials(Readable.from([input])), /Invalid office credentials/);
  await assert.rejects(officeCredentials({ isTTY: true }), /stdin/);
});

test("office reads stop at expiry even while the approval row awaits DynamoDB TTL", async () => {
  const { resolveOffice } = require("../dist/lib/office-browser");
  const bearer = "office1." + (now + 200) + "." + "D".repeat(43);
  const directory = { officeSession: async () => ({ member: hash, expires: now + 30 }) };
  assert.deepEqual(await resolveOffice(bearer, directory, async () => ["crats"], now + 29), { group: "crats", expires: now + 30 });
  assert.equal(await resolveOffice(bearer, directory, async () => ["crats"], now + 30), undefined);
});
