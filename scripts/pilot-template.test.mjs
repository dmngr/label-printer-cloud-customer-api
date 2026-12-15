import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { FakeDynamo } = require("../dist/test/fake-dynamo");
const db = new FakeDynamo();
test.after(db.install());
const { loadOptions } = require("../dist/config");
const { DynamoCustomerApiStore } = require("../dist/storage/dynamo-store");
const { PrintRequestStore } = require("../dist/storage/print-request-store");
const { PanelStoreDirectory } = require("../dist/storage/panel-store");
const { CommissioningPrint } = require("../dist/lib/technician-print");
const { pilot, officePath, panelDeviceAction } = require("../dist/lib/panel-office");
const layout = require("../dist/lib/pilot-template.json");
const options = loadOptions();
const store = new DynamoCustomerApiStore(options);
const print = new CommissioningPrint(store, new PrintRequestStore(options));
const deviceCode = "installation-" + pilot.installation;
const commands = () => [...db.table(options.deviceCommandsTableName).values()];
const payload = row => JSON.parse(row.PayloadJson.S);
function mirror(overrides = {}) {
  db.seed(options.catalogTemplatesTableName, {
    Id: { N: "77" },
    LocalTemplateId: { N: "2" },
    Code: { S: layout.code },
    CodeSortKey: { S: layout.code + "#2" },
    DeviceCode: { S: deviceCode },
    Width: { N: "55" },
    Height: { N: "25" },
    LayoutJson: { S: layout.layoutJson },
    IsActive: { BOOL: true },
    ...overrides,
  });
}
function fixture() {
  db.tables.clear();
  const now = Math.floor(Date.now() / 1000);
  const admin = { user: "operator", expires: now + 120 };
  const time = { S: new Date().toISOString() };
  db.seed(options.devicesTableName, {
    DeviceCode: { S: deviceCode },
    InstallationId: { S: pilot.installation },
    HostName: { S: "CRATS-ARISTOT-K" },
    DeviceName: { S: pilot.hostname + " Label Ninja" },
    StoreCode: { S: "193624" },
    Group: { S: "crats" },
    AppVersion: { S: "1.0.139" },
    LastSeenAtUtc: time,
    PrintersReportedAtUtc: time,
    PrintRequestProtocolVersion: { S: "1" },
    PrintersJson: { S: JSON.stringify([{ name: "OCBP-401DT", isDefault: true }]) },
  });
  const row = db.table(options.devicesTableName).get(deviceCode);
  const source = { storeSession: true };
  db.seed("authority", { CounterName: { S: "pilot" } });
  const guards = () => [
    {
      ConditionCheck: {
        TableName: "authority",
        Key: { CounterName: { S: "pilot" } },
        ConditionExpression: "attribute_exists(CounterName)",
      },
    },
  ];
  const actions = {
    device: code => store.getDevice(code, true),
    status: (g, d) => print.status(g, d),
    print: (g, d, job, expires) => print.submit(g, d, job, expires, guards, source.storeSession ? "panel-store" : "panel-office"),
  };
  const call = (action = "test-print") => panelDeviceAction(officePath + "/" + action, undefined, admin, {}, { ...actions, ...source }, now);
  return { row, admin, call, source };
}

test("only the exact store installation can use the Windows name; preview and status never write", async () => {
  const { call, source, row, admin } = fixture();
  assert.equal((await call("preview")).body.status, "online");
  assert.equal((await call("test-status")).body.status, "unsent");
  for (const [field, S] of Object.entries({
    HostName: "CRATS-ARISTOT",
    DeviceName: "crats-aristot-kds1 Label Ninja",
    StoreCode: "303985",
    Group: "other",
    InstallationId: "other",
    DeviceCode: "other",
    AppVersion: "1.0.138",
  })) {
    const original = row[field];
    row[field] = { S };
    assert.equal((await call()).body.error, "device_identity_changed", field);
    row[field] = original;
  }
  source.storeSession = false;
  assert.equal((await call()).body.error, "device_identity_changed");
  row.HostName = { S: pilot.hostname };
  assert.equal((await call()).body.error, "template_not_ready");
  source.storeSession = true;
  admin.expires -= 119;
  assert.equal((await call()).body.error, "approval_expiring");
  assert.equal(commands().length, 0);
});

test("incompatible agent, stale printer, inactive or different template all fail without a write", async () => {
  const { call, row } = fixture();
  row.PrintRequestProtocolVersion.S = "0";
  assert.equal((await call()).status, 409);
  row.PrintRequestProtocolVersion.S = "1";
  row.PrintersReportedAtUtc = { S: new Date(0).toISOString() };
  assert.equal((await call()).body.error, "printer_not_ready");
  row.PrintersReportedAtUtc = row.LastSeenAtUtc;
  for (const override of [{ IsActive: { BOOL: false } }, { Width: { N: "57" } }, { LayoutJson: { S: "{}" } }]) {
    mirror(override);
    assert.equal((await call()).body.error, "template_not_ready");
  }
  assert.equal(commands().length, 0);
});

test("concurrent commissioning, lost transaction reply and replay create one layout and one copy", async t => {
  const { call } = fixture();
  const send = db.send.bind(db);
  let lost = false;
  t.mock.method(db, "send", async cmd => {
    const result = await send(cmd);
    if (!lost && cmd.kind === "TransactWriteItemsCommand") {
      lost = true;
      mirror();
      throw new Error("response lost after commit");
    }
    return result;
  });
  const results = await Promise.all([call(), call()]);
  const prep = commands()[0];
  assert.equal(prep.CommandType.S, "upsert-template");
  assert.equal(prep.DeviceCode.S, deviceCode);
  assert.deepEqual(payload(prep), {
    Id: null,
    Code: layout.code,
    Name: layout.name,
    Width: 55,
    Height: 25,
    LayoutJson: layout.layoutJson,
    PrinterName: "OCBP-401DT",
  });
  assert.equal(results[0].body.id, results[1].body.id);
  assert.equal((await call()).body.id, results[0].body.id);
  assert.deepEqual(
    commands().map(c => c.CommandType.S),
    ["upsert-template", "print-request"],
  );
  const job = payload(commands()[1]);
  assert.equal(job.quantity, 1);
  assert.equal(job.deviceCode, deviceCode);
  assert.equal(job.printerName, "OCBP-401DT");
  assert.equal(job.templateFingerprint, "sha256:7ea6db083f7e7ba318dbabd826814c0e9ea18194648234fc0880e67846693011");
  assert.equal(job.fields.ordernumber, "#1301");
  assert.equal(job.fields.orderchannel, "Wolt");
  for (const el of JSON.parse(layout.layoutJson).elements) {
    assert.equal(el.type, "text");
    assert.ok(el.x >= 1.5 && el.y >= 1.5 && el.x + el.width <= 53.5 && el.y + el.height <= 23.5);
    assert.ok(Object.hasOwn(job.fields, el.field.toLowerCase()));
  }
});

test("template update requires both installation scopes plus the live store role at commit", async () => {
  const directory = new PanelStoreDirectory("enrollments", { offer: async () => undefined });
  const a = { user: "operator", scope: "commission:test-print:" + pilot.installation, revision: 2, grantHash: "fixture" };
  const [grant, role] = directory.conditions(a, true).map(e => e.ConditionCheck);
  assert.match(grant.ConditionExpression, /contains\(Scopes,:scope\).*contains\(Scopes,:kds\)/u);
  assert.equal(grant.ExpressionAttributeValues[":scope"].S, a.scope);
  assert.equal(grant.ExpressionAttributeValues[":kds"].S, "commission:kds:" + pilot.installation);
  assert.equal(role.ExpressionAttributeValues[":store"].S, pilot.store);
  const { call } = fixture();
  db.table("authority").clear();
  await assert.rejects(call, { name: "TransactionCanceledException" });
  assert.equal(commands().length, 0);
});

test("a removed printer or revocation while waiting cannot release a print or duplicate preparation", async t => {
  const { call, row } = fixture();
  const send = db.send.bind(db);
  t.mock.method(db, "send", async cmd => {
    const result = await send(cmd);
    if (cmd.kind === "TransactWriteItemsCommand") {
      mirror();
      row.PrintersJson = { S: "[]" };
    }
    return result;
  });
  assert.equal((await call()).body.error, "printer_not_ready");
  row.PrintersJson = { S: '[{"name":"OCBP-401DT"}]' };
  db.table("authority").clear();
  assert.equal((await call()).body.error, "commissioning_target_or_access_changed");
  assert.equal((await call("test-status")).body.status, "unsent");
  assert.deepEqual(
    commands().map(c => c.CommandType.S),
    ["upsert-template"],
  );
});

test("late catalog confirmation leaves the receipt unsent and never repeats the update", async t => {
  t.mock.method(require("node:timers/promises"), "setTimeout", async () => {});
  const { call } = fixture();
  for (let i = 0; i < 2; i++) {
    assert.equal((await call()).body.error, "template_sync_pending");
    assert.equal((await call("test-status")).body.status, "unsent");
  }
  assert.deepEqual(
    commands().map(c => c.CommandType.S),
    ["upsert-template"],
  );
  mirror();
  const printed = await call();
  assert.equal(printed.body.status, "Pending");
  db.table(options.catalogTemplatesTableName).clear();
  assert.equal((await call()).body.id, printed.body.id);
  assert.deepEqual(
    commands().map(c => c.CommandType.S),
    ["upsert-template", "print-request"],
  );
});
