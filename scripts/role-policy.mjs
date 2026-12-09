import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const maxRolePolicySize = 10240;

// This role has exactly one inline policy. The release tool verifies that before writing it.
export function rolePolicyDocument(policy) {
  let document = JSON.stringify(policy);
  if (document.length <= maxRolePolicySize) return document;

  // Sid labels describe statements for maintainers. IAM evaluates the remaining fields.
  const statements = policy.Statement.map(statement => {
    const copy = { ...statement };
    delete copy.Sid;
    return copy;
  });
  document = JSON.stringify({ ...policy, Statement: statements });
  if (document.length > maxRolePolicySize) {
    throw new Error(`Customer API role policy is ${document.length} characters after omitting Sid labels. The limit is ${maxRolePolicySize}.`);
  }
  return document;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const policyFile = new URL("../infra/customer-api-execution-policy.json", import.meta.url);
  console.log(`Customer API inline policy: ${rolePolicyDocument(JSON.parse(readFileSync(policyFile, "utf8"))).length} / ${maxRolePolicySize} characters`);
}
