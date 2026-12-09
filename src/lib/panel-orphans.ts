import { type VerifiedInstallation } from "./installation-enrollments";
import { pilot } from "./panel-office";
import { panelReply } from "./panel-store-request";
import { panelGrantReference, panelCredentialName } from "./panel-service-credential";
import { panelDelegation, PanelStoreDirectory, type PanelTarget } from "../storage/panel-store";
import { firstActivation, panelStoreAdmin } from "../storage/panel-activation";
import type { InstallationEnrollments } from "../storage/installation-enrollments";
import type { DeviceRecord } from "../types";

type Session = { group: string; store: string; user: string; action: string; installationId?: string; generation?: string };
type Device = (code: string) => Promise<DeviceRecord | null>;
const changed = () => panelReply(409, { error: "installation_changed" });

export function storeCandidates(offers: VerifiedInstallation[], store: string, now: number) {
  return offers.filter(offer => offer.storeCode === store && !!offer.serverId && !!offer.hostname && offer.expiresAt > now + 5);
}

export async function panelOrphans(req: Session, table: string, directory: InstallationEnrollments, device: Device) {
  const { group, store, user } = req;
  if (!(await panelStoreAdmin(group, store, user))) return panelReply(403, { error: "panel_access_required" });
  const now = Math.floor(Date.now() / 1000);
  const credentialPath = "/label-ninja/integrations/dm-panel/" + group + "/" + store + "/credential";
  const configured =
    credentialPath === panelCredentialName || (process.env.PANEL_INVENTORY_CREDENTIAL_PATHS ?? "").split(",").includes(credentialPath);
  const hash = configured ? await panelGrantReference(undefined, credentialPath) : undefined;
  const delegation = hash ? await panelDelegation(group, store, hash, now) : undefined;
  const visible = (id: string) => delegation?.scopes.includes("inventory:unpaired") || delegation?.scopes.includes("commission:kds:" + id);
  const chainScope = (id: string) =>
    delegation?.scopes.includes("commission:unassigned:" + id) || delegation?.scopes.includes("commission:unassigned");
  const pilotSite = group === pilot.group && store === pilot.store;
  if (
    req.action === "orphan-pair" &&
    !delegation?.scopes.includes("commission:kds:" + req.installationId) &&
    !chainScope(req.installationId!) &&
    !(pilotSite && req.installationId === pilot.installation)
  )
    return panelReply(403, { error: "store_or_integration_access_required" });
  if (req.action === "orphan-status") {
    if (!visible(req.installationId!) && !chainScope(req.installationId!)) return panelReply(403, { error: "store_or_integration_access_required" });
    const current = await device("installation-" + req.installationId);
    const connected =
      current &&
      Number.isFinite(Date.parse(current.lastSeenAtUtc ?? "")) &&
      current.deviceCode === "installation-" + req.installationId &&
      current.installationId === req.installationId &&
      current.storeId === group &&
      current.storeCode === store;
    return panelReply(200, { status: connected ? "connected" : "waiting" });
  }

  const items =
    req.action === "orphan-list"
      ? delegation
        ? await directory.offers(group)
        : pilotSite
          ? [await directory.offer(group, pilot.installation)]
          : []
      : [await directory.offer(group, req.installationId!)];
  const offers = storeCandidates(
    items.filter((o): o is VerifiedInstallation => !!o),
    store,
    now,
  );
  const chain = req.action === "orphan-list" ? await directory.chainOffers(group) : [await directory.chainOffer(group, req.installationId!)];
  const unassigned = chain.filter(
    (row): row is VerifiedInstallation =>
      !!row &&
      !row.storeCode &&
      row.serverId === "label-ninja:" + row.installationId &&
      row.expiresAt > now + 5 &&
      !offers.some(existing => existing.installationId === row.installationId),
  );
  if (req.action === "orphan-list") {
    const eligible = offers.filter(
      o =>
        visible(o.installationId) ||
        (pilotSite && o.installationId === pilot.installation && o.serverId === pilot.server && o.hostname.toLowerCase() === pilot.hostname),
    );
    eligible.push(...unassigned);
    const unpaired = [];
    const requested = await directory.pendingForStore(group, store, now);
    for (let offset = 0; offset < eligible.length; offset += 10) {
      const page = eligible.slice(offset, offset + 10);
      const registered = await Promise.all(
        page.map(async offer => {
          if (!offer.storeCode && !(await directory.confirmChain(group, offer))) return true;
          return !!(await device("installation-" + offer.installationId));
        }),
      );
      for (const [index, offer] of page.entries()) {
        if (registered[index]) continue;
        const { installationId, serverId, hostname, generation, externalIp, localIps, seenAt, expiresAt } = offer;
        unpaired.push({
          installationId,
          serverId,
          hostname,
          generation,
          ...((!offer.storeCode || visible(installationId)) && { externalIp, localIps, seenAt }),
          unassigned: !offer.storeCode,
          expiresAt,
          canPair:
            (!offer.storeCode ? !!chainScope(installationId) : !!delegation?.scopes.includes("commission:kds:" + installationId)) ||
            (pilotSite && installationId === pilot.installation && serverId === pilot.server && hostname.toLowerCase() === pilot.hostname),
          status: requested.has(installationId) ? "requested" : "available",
        });
      }
    }
    return panelReply(200, { store, items: unpaired });
  }

  const offer = offers[0] ?? unassigned[0];
  if (!offer || req.generation !== offer.generation || req.installationId !== offer.installationId) return changed();
  if (!offer.storeCode && (!chainScope(offer.installationId) || !(await directory.confirmChain(group, offer)))) return changed();
  if (
    offer.storeCode &&
    !visible(offer.installationId) &&
    !(pilotSite && offer.installationId === pilot.installation && offer.serverId === pilot.server && offer.hostname.toLowerCase() === pilot.hostname)
  )
    return panelReply(403, { error: "store_or_integration_access_required" });
  const current = await device("installation-" + offer.installationId);
  if (current)
    return current.installationId === offer.installationId && current.storeId === group && current.storeCode === store
      ? panelReply(200, {
          status:
            current.deviceCode === "installation-" + offer.installationId && Number.isFinite(Date.parse(current.lastSeenAtUtc ?? ""))
              ? "connected"
              : "requested",
        })
      : changed();
  const target: PanelTarget = { group, store, installation: offer.installationId, server: offer.serverId, hostname: offer.hostname };
  const db = new PanelStoreDirectory(table, directory, target, offer.storeCode ? "panel-inventory-v1" : "panel-chain-v1");
  const authorize = async () => {
    const hash = await panelGrantReference(undefined, credentialPath);
    return hash && db.authorize(user, hash, false, Math.floor(Date.now() / 1000));
  };
  let actor = await authorize();
  if (
    !actor &&
    group === pilot.group &&
    store === pilot.store &&
    offer.installationId === pilot.installation &&
    offer.hostname.toLowerCase() === pilot.hostname &&
    offer.serverId === pilot.server
  ) {
    const activation = await firstActivation(table, directory, user, "activate", offer.generation);
    if (activation.statusCode !== 200 || JSON.parse(activation.body).status !== "activation_ready") return activation;
    actor = await authorize();
  }
  if (!actor) return panelReply(403, { error: "store_or_integration_access_required" });
  if (!(await db.connect(actor, offer.generation))) return changed();
  return panelReply(200, { status: "requested" });
}
