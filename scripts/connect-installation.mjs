// Run locally on the operator workstation. All production authorization stays in the customer API.
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

const api = "https://qqk5lvoos7ljgftlleth5ize2i0nwkxe.lambda-url.eu-west-1.on.aws";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const id = /^[\w.:-]{1,128}$/;
const usage = "node scripts/connect-installation.mjs --group GROUP --store STORE --server SERVER --hostname HOST --installation UUID [--apply]";

export async function connect(target, token, apply, send = fetch, now = Date.now) {
  const { group, store, server, hostname, installation } = target;
  if (
    ![group, store, server].every(v => typeof v === "string" && id.test(v)) ||
    typeof hostname !== "string" ||
    !/^[\w.-]{1,63}$/.test(hostname) ||
    typeof installation !== "string" ||
    !uuid.test(installation)
  )
    throw Error("Invalid target. " + usage);
  if (typeof token !== "string" || !/^[a-zA-Z0-9_-]{43}$/.test(token)) {
    throw Error("An operator-owned Label Ninja Cloud group credential is required on standard input.");
  }
  async function request(path, body) {
    return send(api + path, {
      method: body ? "POST" : "GET",
      headers: { Authorization: "Bearer " + token, ...(body && { "Content-Type": "application/json" }) },
      ...(body && { body: JSON.stringify(body) }),
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
  }
  const route = "/api/v1/me/groups/" + encodeURIComponent(group) + "/enrollments";
  const list = await request(route);
  if (!list.ok) throw Error("Label Ninja refused enrollment lookup (HTTP " + list.status + ").");
  const { items } = await list.json();
  if (!Array.isArray(items)) throw Error("Unexpected enrollment response.");
  const deviceCode = "installation-" + installation;
  const device = await request("/api/v1/me/devices/" + deviceCode);
  if (device.ok) {
    const d = await device.json();
    if (
      d.groupId !== group ||
      d.storeCode !== store ||
      d.installationId !== installation ||
      d.deviceCode !== deviceCode ||
      d.hostName?.toLowerCase() !== hostname.toLowerCase()
    )
      throw Error("Existing device identity does not match.");
    return {
      status: d.isOnline === true && Number.isFinite(Date.parse(d.lastSeenAtUtc)) ? "online" : "registered",
      group,
      store,
      hostname,
      installation,
      appVersion: d.appVersion,
      lastSeenAtUtc: d.lastSeenAtUtc,
      printers: d.printers,
      printersReportedAtUtc: d.printersReportedAtUtc,
    };
  }
  if (device.status !== 404) throw Error("Device lookup failed (HTTP " + device.status + ").");
  const matches = items.filter(v => v?.installationId === installation);
  if (matches.length !== 1) throw Error("Expected one current offer for the specified installation.");
  const offer = matches[0];
  if (
    offer.storeCode !== store ||
    offer.serverId !== server ||
    offer.hostname?.toLowerCase() !== hostname.toLowerCase() ||
    typeof offer.generation !== "string" ||
    !uuid.test(offer.generation) ||
    !Number.isSafeInteger(offer.expiresAt) ||
    offer.expiresAt <= Math.floor(now() / 1000) + 5
  )
    throw Error("The current offer does not match the target or has expired.");
  if (!["available", "requested"].includes(offer.status)) throw Error("Unrecognized enrollment state.");
  if (offer.status === "requested" || !apply) return { status: offer.status, group, store, hostname, installation };
  let reply;
  try {
    reply = await request(route + "/" + installation, { serverId: server, storeCode: store, generation: offer.generation });
  } catch {
    throw Error("Delivery is uncertain. Check the same installation without --apply.");
  }
  if (!reply.ok) throw Error("Enrollment request returned HTTP " + reply.status + ". Check the same installation without --apply.");
  const accepted = await reply.json().catch(() => null);
  if (accepted?.status !== "requested") throw Error("Unconfirmed response. Check the same installation without --apply.");
  return { status: "requested", group, store, hostname, installation };
}

async function main() {
  const options = Object.fromEntries(["group", "store", "server", "hostname", "installation"].map(k => [k, { type: "string" }]));
  const { values } = parseArgs({ options: { ...options, apply: { type: "boolean" }, help: { type: "boolean" } } });
  if (values.help) return console.log(usage + "\nPipe this operator's Cloud group credential from its configured secret provider.");
  if (process.stdin.isTTY) throw Error("Use a configured credential provider on standard input.");
  let token = "";
  for await (const chunk of process.stdin) {
    token += chunk.toString();
    if (token.length > 128) throw Error("Invalid credential input.");
  }
  console.log(JSON.stringify(await connect(values, token.trim(), values.apply === true)));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
