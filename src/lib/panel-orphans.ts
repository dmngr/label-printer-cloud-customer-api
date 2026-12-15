import { createHash } from "node:crypto";
import type { VerifiedInstallation } from "./installation-enrollments";
import { panelReply } from "./panel-store-request";
import { PanelStoreDirectory, type PanelTarget } from "../storage/panel-store";
import { panelStoreAdmin } from "../storage/panel-activation";
import type { InstallationEnrollments } from "../storage/installation-enrollments";
import type { DeviceRecord } from "../types";

type Session = { group: string; store: string; user: string; action: string; installationId?: string; generation?: string };
type Device = (code: string) => Promise<DeviceRecord | null>;
const changed = () => panelReply(409, { error: "installation_changed" });

export function storeCandidates(offers: VerifiedInstallation[], store: string, now: number) {
  return offers.filter(offer => offer.storeCode === store && !!offer.serverId && !!offer.hostname && offer.expiresAt > now + 5);
}

// A chain offer can appear in more than one store. Bind the displayed selection
// to the actual Panel session so an account switch cannot retarget a stale click.
// This is a freshness check, never a substitute for authorization.
function selection(req: Session, o: VerifiedInstallation) {
  const digest = createHash("sha256")
    .update(JSON.stringify(["panel-selection-v1", req.group, req.store, req.user, o.installationId, o.serverId, o.generation]))
    .digest("hex");
  return [digest.slice(0, 8), digest.slice(8, 12), digest.slice(12, 16), digest.slice(16, 20), digest.slice(20, 32)].join("-");
}

export async function panelOrphans(req: Session, table: string, directory: InstallationEnrollments, device: Device) {
  const { group, store, user } = req;
  if (!(await panelStoreAdmin(group, store, user))) return panelReply(403, { error: "panel_access_required" });
  const now = Math.floor(Date.now() / 1000);
  const matches = (current: DeviceRecord, id: string) =>
    current.deviceCode === "installation-" + id && current.installationId === id && current.storeId === group && current.storeCode === store;
  const synced = (current: DeviceRecord) => Number.isFinite(Date.parse(current.lastSeenAtUtc ?? ""));

  if (req.action === "orphan-status" && req.installationId) {
    const current = await device("installation-" + req.installationId);
    if (current && matches(current, req.installationId)) return panelReply(200, { status: synced(current) ? "connected" : "waiting" });
    const waiting = await directory.pendingForInstallation(group, store, req.installationId, now);
    return panelReply(200, { status: waiting ? "waiting" : "expired" });
  }

  const list = req.action === "orphan-list";
  if (!list && (req.action !== "orphan-pair" || !req.installationId || !req.generation)) return changed();
  const [registered, chain] = await Promise.all([
    list ? directory.offers(group) : directory.offer(group, req.installationId!).then(o => (o ? [o] : [])),
    list ? directory.chainOffers(group) : directory.chainOffer(group, req.installationId!).then(o => (o ? [o] : [])),
  ]);
  const offers = storeCandidates(registered, store, now);
  const bound = new Set(registered.filter(o => o.expiresAt > now).map(o => o.installationId));
  for (const o of chain) {
    if (o.restrictedStoreCode !== undefined && o.restrictedStoreCode !== store) continue;
    if (!o.storeCode && o.serverId === "label-ninja:" + o.installationId && o.expiresAt > now + 5 && !bound.has(o.installationId)) offers.push(o);
  }
  if (list) {
    const unpaired = [];
    const requested = offers.length ? await directory.pendingForStore(group, store, now) : new Set<string>();
    for (let offset = 0; offset < offers.length; offset += 10) {
      const page = offers.slice(offset, offset + 10);
      const eligible = await Promise.all(
        page.map(async o => !(await device("installation-" + o.installationId)) && (await directory.confirmManaged(group, o, store))),
      );
      for (const [index, o] of page.entries()) {
        if (!eligible[index] || o.expiresAt <= Math.floor(Date.now() / 1000) + 5) continue;
        const { installationId, serverId, hostname, externalIp, localIps, seenAt, expiresAt } = o;
        const pending = requested.has(installationId);
        unpaired.push({
          installationId,
          serverId,
          hostname,
          generation: selection(req, o),
          externalIp,
          localIps,
          seenAt,
          expiresAt,
          unassigned: !o.storeCode && o.restrictedStoreCode === undefined,
          canPair: !pending,
          status: pending ? "requested" : "available",
        });
      }
    }
    return panelReply(200, { store, items: unpaired });
  }

  const offer = offers.find(o => req.installationId === o.installationId && req.generation === selection(req, o));
  if (!offer) return changed();
  const current = await device("installation-" + offer.installationId);
  if (current) return matches(current, offer.installationId) ? panelReply(200, { status: synced(current) ? "connected" : "requested" }) : changed();
  if (!(await directory.confirmManaged(group, offer, store))) return changed();
  const target: PanelTarget = { group, store, installation: offer.installationId, server: offer.serverId, hostname: offer.hostname };
  const db = new PanelStoreDirectory(table, directory, target, offer.storeCode ? "panel-inventory-v1" : "panel-chain-v1");
  if (!(await db.connectFromSession(user, offer.generation, offer.expiresAt))) return changed();
  return panelReply(200, { status: "requested" });
}
