// Passwordless workstation login through the corporate Access application configured in Label Ninja Cloud.
import { readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
const exec = promisify(execFile);
const api = "https://qqk5lvoos7ljgftlleth5ize2i0nwkxe.lambda-url.eu-west-1.on.aws/api/v1/technician/";
const usage =
  "node scripts/technician.mjs identity|preview|connect|link|revoke|assign|withdraw|test-print|test-status [--group GROUP --store STORE --server SERVER --hostname HOST --installation UUID] [--subject ID] [--allow-test-print | --store-wide] [--job JSON_FILE] | approve-office-browser|revoke-office-browser --group crats --request PUBLIC_REQUEST";
const officeAction = action => ["approve-office-browser", "revoke-office-browser"].includes(action);
const management = action => officeAction(action) || ["assign", "withdraw"].includes(action);
const needsOwner = action => action === "link" || management(action);

async function call(action, token, body, owner, send = fetch) {
  const response = await send(api + action, {
    method: body ? "POST" : "GET",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    headers: {
      ...(token && { Authorization: "Bearer " + token }),
      ...(body && { "Content-Type": "application/json" }),
      ...(owner && { "X-Label-Ninja-Group-Authorization": "Bearer " + owner }),
    },
    ...(body && { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw Error("Label Ninja returned HTTP " + response.status + " for " + action + ".");
  return response.json();
}
export async function technicianCommand(action, target, request) {
  if (action === "test-print") {
    const { job, ...device } = target;
    const existing = await request("test-status", device);
    if (existing.status !== "unsent") return existing;
    try {
      return await request("test-print", { ...device, job });
    } catch {
      throw Error("Check test-status for the existing commissioning job before any further action.");
    }
  }
  if (action !== "connect") return request(action, action === "identity" ? {} : target);
  const preview = await request("preview", target);
  if (["requested", "registered", "online"].includes(preview.status)) return preview;
  if (
    preview.status !== "available" ||
    preview.installation !== target.installation ||
    preview.group !== target.group ||
    preview.store !== target.store ||
    preview.server !== target.server ||
    preview.hostname !== target.hostname ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(preview.generation) ||
    !Number.isSafeInteger(preview.expiresAt) ||
    preview.expiresAt <= Date.now() / 1000 + 5
  )
    throw Error("Offer does not match the selected workstation.");
  try {
    const reply = await request("connect", { ...target, generation: preview.generation });
    if (reply.status !== "requested" && !["online", "registered"].includes(reply.status)) throw Error("Unexpected enrollment response.");
    return reply;
  } catch {
    throw Error("Enrollment is unconfirmed. Use preview for the same installation before any further action.");
  }
}
async function credential(action) {
  const { application } = await call(management(action) ? "management-login" : "login");
  if (typeof application !== "string" || !/^https:\/\/[a-z0-9-]+\.label\.ninja$/.test(application)) throw Error("Unexpected Access application.");
  const args = ["access", "token", "--app", application];
  const options = { encoding: "utf8", timeout: 120000, maxBuffer: 32768 };
  const read = async () => (await exec("cloudflared", args, options)).stdout.trim();
  let token;
  try {
    token = await read();
  } catch {
    // Capture both streams: some versions print the resulting JWT at login.
    try {
      await exec("cloudflared", ["access", "login", application], options);
      token = await read();
    } catch {
      throw Error("Corporate sign-in did not complete on this workstation.");
    }
  }
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token) || token.length > 16384) throw Error("Invalid corporate sign-in response.");
  return token;
}
export async function officeCredentials(stream) {
  if (stream.isTTY) throw Error("Provide manager credentials from the configured operator provider on stdin.");
  let text = "";
  for await (const chunk of stream) {
    text += chunk.toString();
    if (text.length > 17000) throw Error("Invalid office credentials.");
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw Error("Invalid office credentials.");
  }
  if (
    !value ||
    typeof value.groupCredential !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(value.groupCredential) ||
    typeof value.managementAssertion !== "string" ||
    value.managementAssertion.length > 16384 ||
    !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value.managementAssertion)
  )
    throw Error("Invalid office credentials.");
  return value;
}
async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      ...Object.fromEntries(["group", "store", "server", "hostname", "installation", "subject", "job", "request"].map(k => [k, { type: "string" }])),
      help: { type: "boolean" },
      "allow-test-print": { type: "boolean" },
      "store-wide": { type: "boolean" },
    },
  });
  if (values.help) return console.log(usage);
  const [action] = positionals;
  if (
    positionals.length !== 1 ||
    (!officeAction(action) && !["identity", "preview", "connect", "link", "revoke", "assign", "withdraw", "test-print", "test-status"].includes(action))
  )
    throw Error(usage);
  const { help: _help, subject, job, "allow-test-print": permit, "store-wide": storeWide, ...target } = values;
  if (storeWide && (action !== "assign" || permit)) throw Error(usage);
  if (storeWide) target.storeWide = true;
  if (permit && !["assign", "link"].includes(action)) throw Error(usage);
  if (permit) target.allowTestPrint = true;
  if (action === "test-print") {
    if (!job) throw Error(usage);
    target.job = JSON.parse(await readFile(job, "utf8"));
  } else if (job) throw Error(usage);
  if (officeAction(action)) {
    if (
      subject ||
      permit ||
      storeWide ||
      Object.keys(target).sort().join(",") !== "group,request" ||
      target.group !== "crats" ||
      !/^office1\.[1-9][0-9]{9}\.[a-f0-9]{64}$/.test(target.request)
    )
      throw Error(usage);
  } else if (target.request) throw Error(usage);
  if (
    !officeAction(action) &&
    action !== "identity" &&
    !["group", "store", "server", "hostname", "installation"].every(k => typeof target[k] === "string" && target[k])
  )
    throw Error(usage);
  if (["assign", "withdraw"].includes(action)) {
    if (!/^[a-f0-9]{64}$/.test(subject ?? "")) throw Error("Supply the technician identity reported by the identity command.");
    target.subjectId = subject;
  } else if (subject) throw Error("Unexpected subject for this command.");
  let owner;
  let officeToken;
  if (officeAction(action)) {
    const { managementAssertion, groupCredential } = await officeCredentials(process.stdin);
    officeToken = managementAssertion;
    owner = groupCredential;
  } else if (needsOwner(action)) {
    if (process.stdin.isTTY) throw Error("Provide your authorized Label Ninja group credential on standard input.");
    let input = "";
    for await (const part of process.stdin) {
      input += part.toString();
      if (input.length > 128) throw Error("Invalid group credential input.");
    }
    owner = input.trim();
    if (!/^[A-Za-z0-9_-]{43}$/.test(owner)) throw Error("An authorized group credential is required for assignment management.");
  }
  const token = officeToken ?? await credential(action);
  const result = await technicianCommand(action, target, (name, body) => call(name, token, body, owner));
  console.log(JSON.stringify(result));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
