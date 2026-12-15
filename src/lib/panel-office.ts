import { sha256Hex } from "./bearer-authorizer";
import type { DeviceRecord } from "../types";
import type { VerifiedInstallation } from "./installation-enrollments";
import type { PrintTarget } from "./technician-print";

export const pilot = {
  office: "DM-SOFT#193624",
  group: "crats",
  store: "193624",
  server: "kds-crats-aristot-kds2-193624",
  hostname: "crats-aristot-kds2",
  installation: "e21d23cf-b9d7-47ad-a8d4-087cc48b71d5",
};
// Only this Windows installation reports the 15-character machine name.
// Never infer a device or store from a hostname prefix.
export function matchesPilot(d: DeviceRecord, storeSession: boolean) {
  const host = d.hostName?.toLowerCase();
  return (
    d.deviceCode === "installation-" + pilot.installation &&
    d.installationId === pilot.installation &&
    d.storeId === pilot.group &&
    d.storeCode === pilot.store &&
    (host === pilot.hostname ||
      (storeSession && host === "crats-aristot-k" && d.deviceName === pilot.hostname + " Label Ninja" && d.appVersion === "1.0.139"))
  );
}

function fresh(at: string | null, now: number) {
  const t = Date.parse(at ?? "");
  return t >= (now - 300) * 1000 && t <= (now + 5) * 1000;
}

export function pilotPrinterReady(d: DeviceRecord, now: number) {
  return fresh(d.lastSeenAtUtc, now) && fresh(d.printersReportedAtUtc, now) && d.appVersion === "1.0.139" && d.printers?.some(p => p.name === "OCBP-401DT");
}

export const officePath = "/api/v1/me/office-session";
export interface PanelActor {
  user: string;
  expires: number;
}
export interface Approval extends PanelActor {
  request: string;
}
export interface OfficeStore {
  approval(request: string, now: number): Promise<Approval | undefined>;
  offer(group: string, installation: string): Promise<VerifiedInstallation | undefined>;
  requested(approval: Approval, generation: string): Promise<boolean>;
  connect(approval: Approval, generation: string): Promise<boolean>;
}
interface Actions<A extends PanelActor = Approval> {
  storeSession?: true;
  device(code: string): Promise<DeviceRecord | null>;
  status(g: PrintTarget, device: DeviceRecord): Promise<{ status: number; body: object }>;
  print(g: PrintTarget, device: DeviceRecord, job: object, expires: number, approval: A): Promise<{ status: number; body: object }>;
}
const error = (status: number, message: string) => ({ status, body: { error: message } });
export async function panelOffice(
  method: string,
  path: string,
  bearer: string,
  body: string | undefined,
  db: OfficeStore,
  actions: Actions,
  now: number,
) {
  const match = /^office2\.([1-9][0-9]{9})\.[A-Za-z0-9_-]{43}$/.exec(bearer);
  if (!match || +match[1] > now + 300 || +match[1] + 900 <= now) return error(401, "office_approval_required");
  if (
    !(method === "GET" && [officePath, officePath + "/preview", officePath + "/test-status"].includes(path)) &&
    !(method === "POST" && [officePath + "/connect", officePath + "/test-print"].includes(path))
  )
    return error(403, "office_route_forbidden");
  const request = "office2." + match[1] + "." + sha256Hex(bearer);
  const a = await db.approval(request, now);
  if (!a || a.request !== request || a.expires <= now || a.expires > +match[1] + 900) return error(401, "office_approval_required");
  if (path === officePath && !body)
    return { status: 200, body: { group: pilot.group, store: pilot.store, hostname: pilot.hostname, expires: a.expires } };
  return panelDeviceAction(path, body, a, db, actions, now);
}

// Both authenticated entry points share device identity, offer and one-print semantics.
export async function panelDeviceAction<A extends PanelActor>(
  path: string, body: string | undefined, a: A,
  db: { offer: OfficeStore["offer"]; requested(a: A, generation: string): Promise<boolean>; connect(a: A, generation: string): Promise<boolean> },
  actions: Actions<A>, now: number,
) {
  if (!["/preview", "/connect", "/test-status", "/test-print"].some(suffix => path === officePath + suffix))
    return error(403, "unknown_device_action");
  let generation: string | undefined;
  if (path === officePath + "/connect") {
    let input;
    try {
      input = JSON.parse(body ?? "");
    } catch {
      return error(400, "invalid_offer");
    }
    if (
      !input ||
      Object.keys(input).join() !== "generation" ||
      typeof input.generation !== "string" ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(input.generation)
    )
      return error(400, "invalid_offer");
    generation = input.generation;
  } else if (body) return error(400, "unexpected_body");
  const d = await actions.device("installation-" + pilot.installation);
  if (d) {
    if (!matchesPilot(d, actions.storeSession === true)) return error(409, "device_identity_changed");
    const grant: PrintTarget = { ...pilot, subject: sha256Hex("panel:" + pilot.group + ":" + a.user) };
    if (path === officePath + "/test-status") return actions.status(grant, d);
    if (path === officePath + "/test-print") {
      const prior = await actions.status(grant, d);
      if (!("status" in prior.body) || prior.body.status !== "unsent") return prior;
      if (!pilotPrinterReady(d, now))
        return error(409, "printer_not_ready");
      const until = Math.min(a.expires, now + 120);
      if (until <= now + 3) return error(409, "approval_expiring");
      return actions.print(
        grant,
        d,
        {
          printerName: "OCBP-401DT",
          templateCode: "CRATS-ARISTOTELOUS-PRODUCT-55X25-R1",
          templateFingerprint: "sha256:7ea6db083f7e7ba318dbabd826814c0e9ea18194648234fc0880e67846693011",
          fields: {
            stationName: "Πόστο 2",
            orderChannel: "Wolt",
            orderNumber: "#1301",
            footer: "1 από 1",
            subheader: "ΔΟΚΙΜΗ - Dragon Burger",
            content: "Χωρίς πίκλες, έξτρα τσένταρ",
            footerNote: "",
          },
          expiresAtUtc: new Date(until * 1000).toISOString().replace(".000Z", "Z"),
        },
        a.expires,
        a,
      );
    }
    return {
      status: 200,
      body: {
        status: fresh(d.lastSeenAtUtc, now) ? "online" : "registered",
        store: pilot.store,
        hostname: pilot.hostname,
        appVersion: d.appVersion,
        ocom: d.printers?.some(p => p.name === "OCBP-401DT") ?? false,
      },
    };
  }
  if (path.endsWith("/test-status") || path.endsWith("/test-print")) return error(409, "awaiting_first_sync");
  const o = await db.offer(pilot.group, pilot.installation);
  if (
    !o ||
    o.installationId !== pilot.installation ||
    o.storeCode !== pilot.store ||
    o.serverId !== pilot.server ||
    o.hostname.toLowerCase() !== pilot.hostname ||
    o.expiresAt <= now + 5
  )
    return error(409, "no_matching_offer");
  if (generation) {
    if (generation !== o.generation || !(await db.connect(a, generation))) return error(409, "offer_or_approval_changed");
    return { status: 200, body: { status: "requested" } };
  }
  return {
    status: 200,
    body: {
      status: (await db.requested(a, o.generation)) ? "requested" : "available",
      generation: o.generation,
      store: pilot.store,
      hostname: pilot.hostname,
    },
  };
}
