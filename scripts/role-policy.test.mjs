import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { rolePolicyDocument } from "./role-policy.mjs";

test("the release policy fits IAM and preserves every access decision field", () => {
  const source = JSON.parse(readFileSync(new URL("../infra/customer-api-execution-policy.json", import.meta.url), "utf8"));
  const rendered = rolePolicyDocument(source);
  const deployed = JSON.parse(rendered);
  assert.ok(rendered.length <= 10240);
  assert.equal(deployed.Version, source.Version);
  assert.deepEqual(deployed.Statement.map((s, i) => ({ ...s, Sid: source.Statement[i].Sid })), source.Statement);
});

test("preserves small policies, accepts the exact limit and rejects an oversize policy without Sid", () => {
  const policy = { Statement: [{ Effect: "Deny", Resource: "", Sid: "Named" }] };
  assert.deepEqual(JSON.parse(rolePolicyDocument(policy)), policy);
  delete policy.Statement[0].Sid;
  policy.Statement[0].Resource = "x".repeat(10240 - JSON.stringify(policy).length);
  assert.equal(rolePolicyDocument(policy).length, 10240);
  policy.Statement[0].Resource += "x";
  assert.throws(() => rolePolicyDocument(policy), /10241.*10240/);
});
