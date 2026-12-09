import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { panelStoreRequest } = require("../dist/lib/panel-store-request");
const { pilot } = require("../dist/lib/panel-office");
const { PanelStoreDirectory, gateway, systemId } = require("../dist/storage/panel-store");
const storage = require("../dist/storage/installation-enrollments");
const request = () => ({
  httpMethod: "POST",
  resource: "/kds",
  headers: { Authorization: "fixture" },
  body: JSON.stringify({ action: "preview", server: pilot.server }),
  requestContext: {
    apiId: gateway,
    stage: "prod",
    domainName: "paneldelivery.deliverymanager.gr",
    authorizer: { group: pilot.group, store_id: pilot.store, user_id: "store-admin", principalId: "store-admin" },
  },
});

test("only the Panel issuer can confirm the current store session and the body cannot choose the actor or target", async () => {
  const confirm = async token => (token === "fixture" ? "store-admin" : null);
  assert.equal((await panelStoreRequest(request(), confirm)).user, "store-admin");
  for (const change of [
    e => (e.headers = {}),
    e => (e.headers.Authorization = "expired-fixture"),
    e => (e.requestContext.authorizer.user_id = "other"),
    e => (e.requestContext.authorizer.store_id = "303985"),
    e => (e.requestContext.authorizer.group = "other"),
    e => (e.requestContext.apiId = "elsewhere"),
    e => (e.body = JSON.stringify({ action: "connect", server: "other", generation: "1" })),
    e => (e.body = JSON.stringify({ action: "test-print", server: pilot.server, quantity: 2 })),
  ]) {
    const e = request();
    change(e);
    assert.ok((await panelStoreRequest(e, confirm)).error.statusCode >= 400);
  }
  assert.equal((await panelStoreRequest(request(), async () => null)).error.statusCode, 403);
});

test("store admin and independent service grant are both required; printing and commissioning have distinct installation scopes", async t => {
  const hash = "a".repeat(64),
    now = Math.floor(Date.now() / 1000);
  const connect = "commission:kds:" + pilot.installation,
    print = "commission:test-print:" + pilot.installation;
  const grant = {
    SystemId: { S: systemId },
    Group: { S: pilot.group },
    StoreCodes: { L: [{ S: pilot.store }] },
    Scopes: { L: [{ S: connect }] },
    Enabled: { BOOL: true },
    Revision: { N: "3" },
    ExpiresAtUtc: { S: new Date((now + 1000) * 1000).toISOString().replace(".000Z", "Z") },
  };
  const role = { store_id: { S: pilot.store }, superadmin: { BOOL: true }, pos: { BOOL: false } };
  const commands = [];
  class Command {
    constructor(input) {
      this.input = input;
    }
  }
  t.mock.method(storage, "enrollmentStorage", () => ({
    sdk: { GetItemCommand: Command, TransactWriteItemsCommand: Command },
    client: {
      send: async cmd => {
        if (cmd.input.TransactItems) {
          commands.push(cmd.input.TransactItems);
          return {};
        }
        return { Item: cmd.input.TableName === "paneldelivery_users" ? role : grant };
      },
    },
  }));
  const db = new PanelStoreDirectory("enrollments", { offer: async () => undefined });
  const auth = () => db.authorize("store-admin", hash, false, now);
  const a = await auth();
  assert.ok(a);
  assert.equal(await db.authorize("store-admin", hash, true, now), undefined);
  assert.equal(await db.connect(a, "fixture-generation"), true);
  const [authority, admin, offer, consent] = commands[0];
  assert.equal(authority.ConditionCheck.Key.TokenHash.S, hash);
  assert.equal(authority.ConditionCheck.ExpressionAttributeValues[":scope"].S, connect);
  assert.equal(admin.ConditionCheck.Key.user_id.S, "store-admin");
  assert.equal(offer.ConditionCheck.ExpressionAttributeValues[":host"].S, pilot.hostname);
  assert.match(consent.Put.ConditionExpression, /attribute_not_exists\(DispatchedAt\)/);
  assert.equal(consent.Put.Item.PanelUserId.S, "store-admin");
  assert.equal(consent.Put.Item.AuthorityKind.S, "panel-store-v1");
  grant.Scopes.L = [{ S: print }];
  assert.equal(await auth(), undefined);
  assert.equal(await db.connect(await db.authorize("store-admin", hash, true, now), "other"), false);
  grant.Scopes.L = [{ S: connect }];
  for (const [row, key, value] of [
    [grant, "SystemId", { S: "other" }],
    [grant, "StoreCodes", { L: [{ S: "303985" }] }],
    [grant, "Enabled", { BOOL: false }],
    [grant, "ExpiresAtUtc", { S: new Date(now * 1000).toISOString() }],
    [grant, "Revision", { N: "0" }],
    [role, "store_id", { S: "303985" }],
    [role, "superadmin", { BOOL: false }],
    [role, "pos", { BOOL: true }],
  ]) {
    const was = row[key];
    row[key] = value;
    assert.equal(await auth(), undefined);
    row[key] = was;
  }
});

test("the Cloud can only read grant metadata and condition-check it at commit", () => {
  const statements = JSON.parse(readFileSync(new URL("../infra/customer-api-execution-policy.json", import.meta.url))).Statement.filter(s =>
    String(s.Resource).endsWith("/DMLabelPrinterCloudSystemsGrants"),
  );
  assert.deepEqual(statements.map(s => s.Action).sort(), ["dynamodb:ConditionCheckItem", "dynamodb:GetItem"]);
  for (const s of statements)
    assert.deepEqual([...s.Condition["ForAllValues:StringEquals"]["dynamodb:Attributes"]].sort(), [
      "Enabled",
      "ExpiresAtUtc",
      "Group",
      "Revision",
      "Scopes",
      "StoreCodes",
      "SystemId",
      "TokenHash",
    ]);
  assert.equal(
    statements.find(s => s.Action.endsWith("ConditionCheckItem")).Condition.StringEquals["dynamodb:EnclosingOperation"],
    "TransactWriteItems",
  );
});

test("the adapter must possess the independently issued service credential in its own SecureString", async () => {
  const { panelGrantReference, panelCredentialName } = require("../dist/lib/panel-service-credential");
  const { createHash } = require("node:crypto");
  const sample = { Name: panelCredentialName, Type: "SecureString", Value: "ln-system-v1." + "X".repeat(32) };
  const hash = createHash("sha256").update(sample.Value).digest("hex");
  assert.equal(await panelGrantReference(async () => sample), hash);
  for (const entry of [undefined, { ...sample, Value: hash }, { ...sample, Name: "another" }, { ...sample, Type: "String" }])
    assert.equal(await panelGrantReference(async () => entry), undefined);
  assert.equal(
    await panelGrantReference(async () => {
      throw Object.assign(new Error(), { name: "ParameterNotFound" });
    }),
    undefined,
  );
  const policy = JSON.parse(readFileSync(new URL("../infra/customer-api-execution-policy.json", import.meta.url)));
  const rights = policy.Statement.filter(s => [].concat(s.Action).some(a => a.startsWith("ssm:")));
  assert.equal(rights.length, 1);
  assert.equal(rights[0].Action, "ssm:GetParameter");
  assert.equal(rights[0].Resource, "arn:aws:ssm:eu-west-1:787324535455:parameter" + panelCredentialName);
});
