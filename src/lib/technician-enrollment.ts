import type { TechnicianIdentity } from "./technician-identity";
import type { VerifiedInstallation } from "./installation-enrollments";
import type { DeviceRecord } from "../types";

export interface TechnicianGrant {
  group: string;
  store: string;
  member: string;
  revision: string;
  subject: string;
  installation: string;
  server: string;
  testPrint: boolean;
  scope: "installation" | "store";
}
export interface TechnicianTarget {
  group: string;
  store: string;
  server: string;
  hostname: string;
  installation: string;
}
export interface TechnicianDirectory {
  grant(group: string, store: string, subject: string): Promise<TechnicianGrant | undefined>;
  offer(group: string, id: string): Promise<VerifiedInstallation | undefined>;
  link(
    target: TechnicianTarget,
    offer: VerifiedInstallation,
    subject: TechnicianIdentity,
    member: string,
    grantedBy: string,
    allowTest: boolean,
    scope: TechnicianGrant["scope"],
  ): Promise<boolean>;
  revoke(grant: TechnicianGrant, by: string, managerMember?: string): Promise<boolean>;
  requested(grant: TechnicianGrant, offer: VerifiedInstallation): Promise<boolean>;
  connect(grant: TechnicianGrant, offer: VerifiedInstallation, expires: number): Promise<boolean>;
}
interface Readers {
  groups(member: string): Promise<readonly string[]>;
  device(code: string): Promise<DeviceRecord | null>;
  test?(grant: TechnicianGrant, device: DeviceRecord, job: unknown, loginExpires: number): Promise<{ status: number; body: object }>;
  status?(grant: TechnicianGrant, device: DeviceRecord): Promise<{ status: number; body: object }>;
}
const ident = /^[\w.:-]{1,128}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const fail = (status: number, error: string) => ({ status, body: { error } });
const ok = (body: object) => ({ status: 200, body });
export async function technicianEnrollment(
  action: string,
  input: unknown,
  tech: TechnicianIdentity,
  member: string | undefined,
  db: TechnicianDirectory,
  readers: Readers,
  now: number,
) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return fail(400, "invalid_target");
  const values = input as Record<string, unknown>;
  const manager = action === "assign" || action === "withdraw";
  if (manager && (typeof values.subjectId !== "string" || !/^[a-f0-9]{64}$/.test(values.subjectId))) return fail(400, "invalid_subject");
  const allowTest = values.allowTestPrint === true;
  const optionalPrint = (action === "link" || action === "assign") && typeof values.allowTestPrint === "boolean";
  const storeOption = action === "assign" && typeof values.storeWide === "boolean";
  const scope = storeOption && values.storeWide ? "store" : "installation";
  if (scope === "store" && allowTest) return fail(400, "test_print_requires_installation");
  const expected = manager
    ? "group,hostname,installation,server,store,subjectId"
    : action === "connect"
      ? "generation,group,hostname,installation,server,store"
      : "group,hostname,installation,server,store";
  if (
    Object.keys(values)
      .filter(k => !(optionalPrint && k === "allowTestPrint") && !(storeOption && k === "storeWide") && !(action === "test-print" && k === "job"))
      .sort()
      .join(",") !== expected ||
    ![values.group, values.store, values.server].every(v => typeof v === "string" && ident.test(v)) ||
    typeof values.hostname !== "string" ||
    !/^[\w.-]{1,63}$/.test(values.hostname) ||
    typeof values.installation !== "string" ||
    !uuid.test(values.installation) ||
    (action === "connect" && (typeof values.generation !== "string" || !uuid.test(values.generation)))
  )
    return fail(400, "invalid_target");
  if (tech.expires <= now) return fail(401, "expired_login");
  const t = values as unknown as TechnicianTarget;
  if ((manager || action === "link") && (!member || !(await readers.groups(member)).includes(t.group))) return fail(403, "group_access_required");
  const subject = manager ? String(values.subjectId) : tech.id;
  const grant = await db.grant(t.group, t.store, subject);
  if (action === "link" || action === "assign") {
    if (!member) return fail(403, "group_access_required");
    if (grant) {
      return grant.member === member &&
        grant.installation === t.installation &&
        grant.server === t.server &&
        grant.testPrint === allowTest &&
        grant.scope === scope
        ? ok({ status: "linked" })
        : fail(409, "existing_assignment");
    }
    const offer = await db.offer(t.group, t.installation);
    if (!offer || !matches(offer, t, now)) return fail(409, "no_matching_offer");
    return (await db.link(t, offer, { id: subject, expires: tech.expires }, member, tech.id, allowTest, scope))
      ? ok({ status: "linked" })
      : fail(409, "assignment_changed");
  }
  if (
    !grant ||
    grant.subject !== subject ||
    grant.group !== t.group ||
    grant.store !== t.store ||
    (grant.scope === "installation" && (grant.installation !== t.installation || grant.server !== t.server))
  )
    return fail(403, "no_store_access");
  if (action === "revoke" || action === "withdraw")
    return (await db.revoke(grant, tech.id, manager ? member : undefined)) ? ok({ status: "revoked" }) : fail(409, "assignment_changed");
  if (!(await readers.groups(grant.member)).includes(grant.group)) return fail(403, "no_store_access");
  const deviceCode = "installation-" + t.installation;
  const d = await readers.device(deviceCode);
  if (d) {
    if (
      d.deviceCode !== deviceCode ||
      d.installationId !== t.installation ||
      d.storeId !== grant.group ||
      d.storeCode !== grant.store ||
      d.hostName?.toLowerCase() !== t.hostname.toLowerCase()
    )
      return fail(409, "device_identity_changed");
    if (action === "test-status")
      return grant.scope === "installation" && grant.testPrint && readers.status ? readers.status(grant, d) : fail(403, "test_print_not_granted");
    const seen = Date.parse(d.lastSeenAtUtc);
    if (action === "test-print") {
      if (grant.scope !== "installation" || !grant.testPrint || !readers.test) return fail(403, "test_print_not_granted");
      const inventory = Date.parse(d.printersReportedAtUtc ?? "");
      if (![seen, inventory].every(ms => Number.isFinite(ms) && ms >= (now - 300) * 1000 && ms <= (now + 5) * 1000))
        return fail(409, "printer_inventory_not_recent");
      return readers.test(grant, d, values.job, tech.expires);
    }
    return ok({
      status: seen <= (now + 5) * 1000 && seen >= (now - 300) * 1000 ? "online" : "registered",
      group: grant.group,
      store: grant.store,
      installation: t.installation,
      hostname: d.hostName,
      appVersion: d.appVersion,
      printers: d.printers,
      printersReportedAtUtc: d.printersReportedAtUtc,
      lastSeenAtUtc: d.lastSeenAtUtc,
    });
  }
  if (action === "test-print" || action === "test-status") return fail(409, "awaiting_first_sync");
  const offer = await db.offer(grant.group, t.installation);
  if (!offer || !matches(offer, t, now)) return fail(409, "no_matching_offer");
  if (action === "preview")
    return ok({
      ...t,
      generation: offer.generation,
      expiresAt: offer.expiresAt,
      status: (await db.requested(grant, offer)) ? "requested" : "available",
    });
  if (action !== "connect" || values.generation !== offer.generation) return fail(409, "offer_changed");
  return (await db.connect(grant, offer, tech.expires)) ? ok({ status: "requested" }) : fail(409, "offer_or_access_changed");
}
function matches(o: VerifiedInstallation, t: TechnicianTarget, now: number) {
  return (
    o.installationId === t.installation &&
    o.storeCode === t.store &&
    o.serverId === t.server &&
    o.hostname.toLowerCase() === t.hostname.toLowerCase() &&
    o.expiresAt > now + 5 &&
    uuid.test(o.generation)
  );
}
