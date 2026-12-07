import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const read = file => JSON.parse(fs.readFileSync(new URL(file, import.meta.url)));
test("browser can only record consents in the dedicated table as part of a transaction", () => {
  const policies = read("../infra/customer-api-execution-policy.json").Statement.filter(s =>
    s.Resource?.endsWith?.("/DMLabelPrinterCloudEnrollments"),
  );
  assert.equal(policies.length, 3);
  const member = read("../infra/customer-api-execution-policy.json").Statement.find(s => s.Sid === "CheckEnrollmentMembership");
  assert.equal(member.Action, "dynamodb:ConditionCheckItem");
  assert.ok(member.Resource.endsWith("/DMLabelPrinterCloudCustomerTokens"));
  assert.equal(member.Condition.StringEquals["dynamodb:EnclosingOperation"], "TransactWriteItems");
  assert.deepEqual(policies.map(s => s.Action).sort(), ["dynamodb:ConditionCheckItem", "dynamodb:PutItem", "dynamodb:Query"]);
  for (const statement of policies) {
    const condition = statement.Condition;
    assert.equal(statement.Effect, "Allow");
    assert.equal(condition.Null["dynamodb:LeadingKeys"], "false");
    assert.deepEqual(
      condition["ForAllValues:StringLike"]["dynamodb:LeadingKeys"],
      statement.Action === "dynamodb:PutItem" ? ["CONSENT#*"] : ["OFFER#*", "CONSENT#*"],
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
