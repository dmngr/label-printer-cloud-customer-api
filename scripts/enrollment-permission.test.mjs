import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { createRequire } from "node:module";

const read = file => JSON.parse(fs.readFileSync(new URL(file, import.meta.url)));
test("browser can only record consents in the dedicated table as part of a transaction", () => {
  const policies = read("../infra/customer-api-execution-policy.json").Statement.filter(s =>
    s.Resource?.endsWith?.("/DMLabelPrinterCloudEnrollments"),
  );
  const chainRead = policies.find(s => s.Sid === "ReadManagedChainOffer");
  assert.equal(chainRead.Action, "dynamodb:GetItem");
  assert.deepEqual(chainRead.Condition["ForAllValues:StringLike"]["dynamodb:LeadingKeys"], ["UNASSIGNED#*"]);
  for (const attr of ["SourceKey","NodeId","HardwareUuid","PublicKey","ManagedKeyId"]) assert.ok(!chainRead.Condition["ForAllValues:StringEquals"]["dynamodb:Attributes"].includes(attr));
  const workforce = policies.filter(s => s.Sid.includes("Workforce"));
  assert.equal(workforce.length, 2);
  for (const statement of workforce) {
    const keys = statement.Condition["ForAllValues:StringLike"]["dynamodb:LeadingKeys"];
    assert.equal(statement.Condition.Null["dynamodb:LeadingKeys"], "false");
    if (statement.Action === "dynamodb:GetItem") assert.deepEqual(keys, ["TECH#*", "OFFER#*", "CONSENT#*"]);
    else {
      assert.equal(statement.Action,"dynamodb:PutItem");
      assert.deepEqual(keys, ["TECH#*"]);
      assert.equal(statement.Condition.StringEquals["dynamodb:EnclosingOperation"], "TransactWriteItems");
    }
  }
  const office = policies.filter(s => s.Sid.endsWith("OfficeBrowserApproval"));
  assert.deepEqual(office, []);
  const panel = read("../infra/customer-api-execution-policy.json").Statement.filter(s => s.Resource?.endsWith?.("/DMPanelLabelNinjaOfficeApprovals"));
  assert.deepEqual(panel.map(s=>s.Action).sort(), ["dynamodb:ConditionCheckItem","dynamodb:GetItem"]);
  assert.ok(panel.every(s => s.Condition["ForAllValues:StringEquals"]["dynamodb:LeadingKeys"].join() === "DM-SOFT#193624"));
  const activation = policies.filter(s => s.Sid.endsWith('PanelActivationRequest'));
  assert.deepEqual(activation.map(s => s.Action).sort(), ['dynamodb:GetItem', 'dynamodb:UpdateItem']);
  for (const statement of activation) {
    assert.deepEqual(statement.Condition['ForAllValues:StringEquals']['dynamodb:LeadingKeys'], ['PANEL-ACTIVATION#crats#193624']);
    assert.equal(statement.Condition.Null['dynamodb:LeadingKeys'], 'false');
    if (statement.Action === 'dynamodb:UpdateItem') assert.equal(statement.Condition.StringEquals['dynamodb:EnclosingOperation'], 'TransactWriteItems');
  }
  const customer = policies.filter(s => s !== chainRead && !workforce.includes(s) && !office.includes(s) && !activation.includes(s));
  assert.equal(customer.length, 3);
  const member = read("../infra/customer-api-execution-policy.json").Statement.find(s => s.Sid === "CheckEnrollmentMembership");
  assert.equal(member.Action, "dynamodb:ConditionCheckItem");
  assert.ok(member.Resource.endsWith("/DMLabelPrinterCloudCustomerTokens"));
  assert.equal(member.Condition.StringEquals["dynamodb:EnclosingOperation"], "TransactWriteItems");
  assert.deepEqual(customer.map(s => s.Action).sort(), ["dynamodb:ConditionCheckItem", "dynamodb:PutItem", "dynamodb:Query"]);
  for (const statement of customer) {
    const condition = statement.Condition;
    assert.equal(statement.Effect, "Allow");
    assert.equal(condition.Null["dynamodb:LeadingKeys"], "false");
    assert.deepEqual(
      condition["ForAllValues:StringLike"]["dynamodb:LeadingKeys"],
      statement.Action === "dynamodb:PutItem" ? ["CONSENT#*"] : statement.Action === "dynamodb:ConditionCheckItem" ? ["LABEL-ALLOCATION#*", "OFFER#*", "UNASSIGNED#*", "CONSENT#*", "TECH#*"] : ["OFFER#*", "UNASSIGNED#*", "CONSENT#*"],
    );
    if (statement.Action !== "dynamodb:Query") assert.equal(condition.StringEquals["dynamodb:EnclosingOperation"], "TransactWriteItems");
  }
  assert.equal(read("../cloudformation/stack.json").Parameters.EnrollmentsTableName.Default, "");
  const table = read("../cloudformation/enrollments.json").Resources.Enrollments.Properties;
  assert.equal(table.TimeToLiveSpecification.AttributeName, "ExpiresAt");
  assert.deepEqual(
    table.KeySchema.map(key => key.AttributeName),
    ["PartitionKey", "InstallationId"],
  );
});

test("offer reads allow the storage projection and no additional identity fields", () => {
  const { offerProjection } = createRequire(import.meta.url)("../dist/storage/installation-enrollments");
  const fields = offerProjection.split(",").map(field => field.trim());
  assert.ok(fields.includes("RestrictedStoreCode"));
  const statements = read("../infra/customer-api-execution-policy.json").Statement;
  for (const [sid, extras] of [["ReadManagedChainOffer", []], ["ListEnrollmentState", ["DispatchedAt"]]]) {
    const statement = statements.find(s => s.Sid === sid);
    const allowed = statement.Condition["ForAllValues:StringEquals"]["dynamodb:Attributes"];
    assert.deepEqual([...allowed].sort(), ["PartitionKey", ...fields, ...extras].sort(), sid);
    for (const field of ["SourceKey", "NodeId", "HardwareUuid", "PublicKey", "ManagedKeyId"]) {
      assert.ok(!allowed.includes(field), field);
    }
  }
});
