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

test("store first activation is a generation-pinned non-authorizing request, separate from consent and printing", async t => {
  const { firstActivation, activationPartition } = require("../dist/storage/panel-activation");
  const generation = "b7cc135b-3cc3-48db-ae6a-21565deda276";
  const role = { store_id: { S: pilot.store }, superadmin: { BOOL: true }, pos: { BOOL: false } };
  const offer = {
    installationId: pilot.installation,
    serverId: pilot.server,
    hostname: pilot.hostname,
    storeCode: pilot.store,
    generation,
    expiresAt: Math.floor(Date.now() / 1000) + 180,
  };
  let row,
    writes = 0,
    calls = 0;
  class Command {
    constructor(input) {
      this.input = input;
    }
  }
  t.mock.method(storage, "enrollmentStorage", () => ({
    sdk: { GetItemCommand: Command, TransactWriteItemsCommand: Command },
    client: {
      send: async ({ input }) => {
        if (!input.TransactItems) return { Item: input.TableName === "paneldelivery_users" ? role : row };
        const [admin, current, intent] = input.TransactItems;
        assert.equal(admin.ConditionCheck.Key.user_id.S, "store-admin");
        assert.equal(current.ConditionCheck.ExpressionAttributeValues[":gen"].S, generation);
        const update = intent.Update;
        const values = update.ExpressionAttributeValues;
        assert.equal(update.Key.PartitionKey.S, activationPartition);
        assert.equal(update.Key.InstallationId.S, pilot.installation);
        assert.equal(values[":user"].S, "store-admin");
        row = {
          ...update.Key,
          RequestId: values[":id"],
          RequestedBy: values[":user"],
          Generation: values[":gen"],
          StoreCode: values[":store"],
          ServerId: values[":server"],
          ComputerName: values[":host"],
          ExpiresAt: values[":expiry"],
        };
        writes++;
        return {};
      },
    },
  }));
  const run = async (action, gen) =>
    firstActivation("enrollments", { offer: async () => offer }, "store-admin", action, gen, async id => {
      calls++;
      assert.equal(id, row.RequestId.S);
      return "pending";
    });
  assert.equal(JSON.parse((await run("preview")).body).status, "activation_available");
  assert.equal(writes, 0);
  assert.equal((await run("activate", pilot.installation)).statusCode, 409);
  for (const a of ["connect", "test-print"]) assert.equal((await run(a, generation)).statusCode, 503);
  assert.equal(JSON.parse((await run("activate", generation)).body).status, "activation_pending");
  const requestId = row.RequestId.S;
  assert.equal(JSON.parse((await run("preview")).body).requestId, requestId);
  assert.equal(calls, 1);
  assert.equal(JSON.parse((await run("activate", generation)).body).requestId, requestId);
  assert.equal(writes, 1);
  role.pos.BOOL = true;
  assert.equal((await run("activate", generation)).statusCode, 403);
  role.pos.BOOL = false;
  offer.hostname = "other";
  assert.equal((await run("activate", generation)).statusCode, 409);
  assert.equal(calls, 2);
});
test("first activation IAM permits only requests and invocation of the private owner function", () => {
  const policy = JSON.parse(readFileSync(new URL("../infra/customer-api-execution-policy.json", import.meta.url)));
  const invoke = policy.Statement.find(s => s.Sid === "InvokeSystemsActivation");
  assert.equal(invoke.Action, "lambda:InvokeFunction");
  assert.ok(invoke.Resource.endsWith(":function:label-printer-cloud-panel-activation"));
  const update = policy.Statement.find(s => s.Sid === "UpdateItemPanelActivationRequest");
  assert.deepEqual(update.Condition["ForAllValues:StringEquals"]["dynamodb:LeadingKeys"], ["PANEL-ACTIVATION#crats#193624"]);
  assert.equal(update.Condition.StringEquals["dynamodb:EnclosingOperation"], "TransactWriteItems");
});

test("inventory reads and actions are scoped to the verified Panel identity; IP is never an action selector", async () => {
  const { storeCandidates } = require("../dist/lib/panel-orphans");
  const e = request();
  const confirm = async (token, group, store) => (token === "fixture" && group === "crats" && store === "193624" ? "store-admin" : null);
  e.body = JSON.stringify({ action: "orphan-list" });
  assert.equal((await panelStoreRequest(e, confirm)).store, "193624");
  for (const body of [
    { action: "orphan-list", group: "other" },
    { action: "orphan-pair", generation: "stale", externalIp: "203.0.113.1" },
    { action: "orphan-status", installationId: pilot.installation, storeCode: "303985" },
  ]) {
    e.body = JSON.stringify(body);
    assert.equal((await panelStoreRequest(e, confirm)).error.statusCode, 400);
  }
  const offer = { installationId: pilot.installation, storeCode: "193624", hostname: "pc", serverId: "a", expiresAt: 200, externalIp: "203.0.113.1" };
  assert.deepEqual(storeCandidates([offer, { ...offer, storeCode: "303985" }, { ...offer, expiresAt: 105 }], "193624", 100), [offer]);
});

test("the list exposes network addresses only for fresh unpaired devices in the active store", async t => {
  const { panelOrphans } = require("../dist/lib/panel-orphans");
  const activation = require("../dist/storage/panel-activation");
  t.mock.method(activation, "panelStoreAdmin", async (_group, store, user) => store === "193624" && user === "operator");
  t.mock.method(require("../dist/lib/panel-service-credential"), "panelGrantReference", async () => assert.fail("unexpected grant lookup"));
  const now = Math.floor(Date.now() / 1000);
  const a = {
    installationId: pilot.installation,
    storeCode: "193624",
    serverId: "a",
    hostname: "A",
    generation: "g",
    expiresAt: now + 60,
    seenAt: now,
    externalIp: "203.0.113.1",
    localIps: ["192.168.10.2"],
  };
  const b = { ...a, installationId: "b", serverId: "b", hostname: "B", localIps: ["192.168.10.3"] };
  const records = [
    a,
    b,
    { ...a, installationId: "paired" },
    { ...a, installationId: "other", storeCode: "303985" },
    { ...b, installationId: "expired", expiresAt: now },
  ];
  const lookedUp = [];
  const device = async id => {
    lookedUp.push(id);
    return id === "installation-paired" ? {} : null;
  };
  const directory = {
    chainOffers: async group => {
      assert.equal(group, "crats");
      return ["owned", "transferred"].map(id => ({ ...a, storeCode: "", installationId: id, serverId: "label-ninja:" + id, hostname: id }));
    },
    chainOffer: async () => undefined,
    confirmManaged: async (_group, offer) => offer.storeCode === "193624" || offer.installationId === "owned",
    offers: async group => {
      assert.equal(group, "crats");
      return records;
    },
    pendingForStore: async () => new Set(["b"]),
  };
  const req = { action: "orphan-list", group: "crats", store: "193624", user: "operator" };
  assert.equal((await panelOrphans({ ...req, user: "guest" }, "test", directory, device)).statusCode, 403);
  assert.deepEqual(lookedUp, []);
  const reply = await panelOrphans(req, "test", directory, device);
  const items = JSON.parse(reply.body).items;
  assert.deepEqual(
    items.map(i => [i.hostname, i.localIps[0], i.status]),
    [
      ["A", "192.168.10.2", "available"],
      ["B", "192.168.10.3", "requested"],
      ["owned", "192.168.10.2", "available"],
    ],
  );
  assert.deepEqual(
    items.map(i => i.canPair),
    [true, false, true],
  );
  const readOnly = await panelOrphans(
    { ...req, user: "guest", action: "orphan-pair", installationId: "b", generation: "g" },
    "test",
    directory,
    device,
  );
  assert.equal(readOnly.statusCode, 403);
  assert.ok(!lookedUp.includes("installation-other") && !lookedUp.includes("installation-expired"));
  const [owned] = await directory.chainOffers("crats");
  for (const restrictedStoreCode of ["193624", "303985", ""]) {
    directory.chainOffers = async () => [{ ...owned, restrictedStoreCode }];
    const response = await panelOrphans(req, "test", directory, device);
    const entry = JSON.parse(response.body).items.find(o => o.hostname === "owned");
    if (restrictedStoreCode === req.store) {
      assert.equal(entry.unassigned, false);
      assert.equal(entry.canPair, true);
    } else assert.equal(entry, undefined);
  }
});

for (const chain of [false, true]) {
  test("verified store session pairs once without a Systems grant: " + (chain ? "confirmed chain" : "managed KDS"), async t => {
    const { panelOrphans } = require("../dist/lib/panel-orphans");
    const id = "39b92241-1814-49e1-9536-f88b71ba18c5",
      group = "another-chain",
      store = "654321";
    const now = Math.floor(Date.now() / 1000);
    const offer = {
      installationId: id,
      generation: "9232532a-598d-4444-8526-61665901eeee",
      hostname: "workstation",
      storeCode: chain ? "" : store,
      serverId: chain ? "label-ninja:" + id : "another-kds",
      expiresAt: now + 75,
    };
    const role = { store_id: { S: store }, superadmin: { BOOL: true }, pos: { BOOL: false } };
    const transactions = [];
    let conflict = false,
      verified = true,
      current;
    class Command {
      constructor(input) {
        this.input = input;
      }
    }
    t.mock.method(storage, "enrollmentStorage", () => ({
      sdk: { GetItemCommand: Command, TransactWriteItemsCommand: Command },
      client: {
        send: async ({ input }) => {
          if (input.TransactItems) {
            const tx = input.TransactItems;
            if (transactions.length) {
              const reasons = tx.map(() => ({ Code: "None" }));
              reasons[reasons.length - 1].Code = "ConditionalCheckFailed";
              if (conflict) reasons[0].Code = "ConditionalCheckFailed";
              throw Object.assign(new Error(), { name: "TransactionCanceledException", CancellationReasons: reasons });
            }
            transactions.push(tx);
            return {};
          }
          if (input.TableName === "paneldelivery_users") {
            assert.equal(input.Key.group.S, group);
            assert.equal(input.ConsistentRead, true);
            return { Item: role };
          }
          assert.equal(input.TableName, "enrollments");
          assert.equal(input.Key.PartitionKey.S, "CONSENT#" + group);
          return { Item: transactions[0].at(-1).Put.Item };
        },
      },
    }));
    const directory = {
      offers: async () => (chain ? [] : [offer]),
      offer: async () => (chain ? undefined : offer),
      chainOffers: async () => (chain ? [offer] : []),
      chainOffer: async () => (chain ? offer : undefined),
      confirmManaged: async (g, selected, sessionStore) => {
        assert.equal(g, group);
        assert.equal(selected.installationId, id);
        return verified && sessionStore === store;
      },
      pendingForStore: async () => new Set(),
      pendingForInstallation: async (_group, code, target) => code === store && target === id && transactions.length === 1,
    };
    const call = async body => {
      const event = request();
      event.requestContext.authorizer.group = group;
      event.requestContext.authorizer.store_id = role.store_id.S;
      event.body = JSON.stringify(body);
      const req = await panelStoreRequest(event, async () => "store-admin");
      return req.error ?? panelOrphans(req, "enrollments", directory, async () => current);
    };
    const list = { action: "orphan-list" };
    const row = JSON.parse((await call(list)).body).items[0];
    assert.equal(row.canPair, true);
    const pair = { action: "orphan-pair", installationId: id, generation: row.generation };
    assert.notEqual(row.generation, offer.generation);
    assert.equal((await call({ ...pair, store })).statusCode, 400);
    role.pos.BOOL = true;
    assert.equal((await call(pair)).statusCode, 403);
    role.pos.BOOL = false;
    role.store_id.S = "555555";
    assert.deepEqual(JSON.parse((await call(list)).body).items, []);
    assert.equal((await call(pair)).statusCode, 409);
    role.store_id.S = store;
    verified = false;
    assert.equal((await call(pair)).statusCode, 409);
    verified = true;
    assert.equal((await call({ ...pair, generation: offer.generation })).statusCode, 409);
    assert.equal(transactions.length, 0);
    assert.equal(JSON.parse((await call(pair)).body).status, "requested");
    assert.equal(JSON.parse((await call(pair)).body).status, "requested");
    conflict = true;
    assert.equal((await call(pair)).statusCode, 409);
    assert.equal(transactions.length, 1);
    const tx = transactions[0],
      saved = tx.at(-1).Put.Item;
    assert.equal(tx.length, chain ? 4 : 3);
    assert.equal(tx[0].ConditionCheck.TableName, "paneldelivery_users");
    assert.equal(tx[0].ConditionCheck.Key.group.S, group);
    assert.equal(tx[0].ConditionCheck.ExpressionAttributeValues[":store"].S, store);
    assert.equal(saved.StoreCode.S, store);
    assert.equal(saved.PanelUserId.S, "store-admin");
    assert.equal(saved.Generation.S, offer.generation);
    assert.equal(saved.AuthorityKind.S, chain ? "panel-session-chain-v1" : "panel-session-kds-v1");
    assert.equal(Number(saved.ExpiresAt.N), offer.expiresAt);
    assert.equal(saved.IntegrationHash, undefined);
    assert.equal(saved.CommissionScope, undefined);
    assert.match(tx.at(-1).Put.ConditionExpression, /attribute_not_exists\(DispatchedAt\)/);
    const status = { action: "orphan-status", installationId: id };
    assert.equal(JSON.parse((await call(status)).body).status, "waiting");
    current = { deviceCode: "installation-" + id, installationId: id, storeId: group, storeCode: store };
    assert.equal(JSON.parse((await call(status)).body).status, "waiting");
    current.lastSeenAtUtc = new Date().toISOString();
    assert.equal(JSON.parse((await call(status)).body).status, "connected");
    role.store_id.S = "555555";
    assert.equal(JSON.parse((await call(status)).body).status, "expired");
  });
}
