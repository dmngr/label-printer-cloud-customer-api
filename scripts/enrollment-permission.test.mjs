import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const read = file => JSON.parse(fs.readFileSync(new URL(file, import.meta.url)));
test("browser can only record consents in the dedicated table as part of a transaction", () => {
  const policies = read("../infra/customer-api-execution-policy.json").Statement.filter(s =>
    s.Resource?.endsWith?.("/DMLabelPrinterCloudEnrollments"),
  );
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
  assert.deepEqual(office.map(s => s.Action).sort(), ["dynamodb:GetItem", "dynamodb:PutItem"]);
  for (const statement of office) {
    assert.equal(statement.Effect, "Allow");
    assert.deepEqual(statement.Condition["ForAllValues:StringEquals"]["dynamodb:LeadingKeys"], ["OFFICE#crats"]);
    assert.equal(statement.Condition.Null["dynamodb:LeadingKeys"], "false");
    if (statement.Action === "dynamodb:PutItem") assert.equal(statement.Condition.StringEquals["dynamodb:EnclosingOperation"], "TransactWriteItems");
  }
  const customer = policies.filter(s => !workforce.includes(s) && !office.includes(s));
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
      statement.Action === "dynamodb:PutItem" ? ["CONSENT#*"] : statement.Action === "dynamodb:ConditionCheckItem" ? ["OFFER#*","CONSENT#*","TECH#*"] : ["OFFER#*", "CONSENT#*"],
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
