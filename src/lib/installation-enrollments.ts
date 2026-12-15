/** Browser-facing consent for a specific installation previously verified by the device management service.
 * Offers are read-only to this component. A consent records user intent and can never issue a device credential.
 */
export interface VerifiedInstallation {
  installationId: string;
  generation: string;
  storeCode: string;
  restrictedStoreCode?: string;
  serverId: string;
  hostname: string;
  expiresAt: number;
  externalIp?: string;
  localIps?: string[];
  seenAt?: number;
}
export interface EnrollmentConsent {
  installationId: string;
  generation: string;
  storeCode: string;
  serverId: string;
}
export interface EnrollmentRepository {
  offers(group: string): Promise<VerifiedInstallation[]>;
  consents(group: string): Promise<EnrollmentConsent[]>;
  request(group: string, offer: EnrollmentConsent, actor: string, now: number): Promise<boolean>;
}
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const identifier = /^[a-zA-Z0-9_.:-]{1,128}$/;
const prefix = "/api/v1/me/groups/";
function matches(a: EnrollmentConsent, b: EnrollmentConsent): boolean {
  return a.installationId === b.installationId && a.generation === b.generation && a.storeCode === b.storeCode && a.serverId === b.serverId;
}
export async function enrollmentRoute(
  method: string,
  path: string,
  groups: readonly string[],
  actor: string,
  rawBody: string | undefined,
  repository: EnrollmentRepository,
  now = Math.floor(Date.now() / 1000),
): Promise<{ status: number; body: unknown } | null> {
  if (!path.startsWith(prefix)) return null;
  const segments = path.slice(prefix.length).split("/");
  if (segments[1] !== "enrollments") return null;
  let group: string;
  try {
    group = decodeURIComponent(segments[0]);
  } catch {
    return { status: 400, body: { error: "invalid_group" } };
  }
  if (!groups.includes(group)) return { status: 403, body: { error: "forbidden_group" } };
  if (method === "GET" && segments.length === 2) {
    const [offers, consents] = await Promise.all([repository.offers(group), repository.consents(group)]);
    const byId = new Map(consents.map(consent => [consent.installationId, consent]));
    const items = offers
      .filter(offer => offer.expiresAt > now)
      .map(offer => {
        const consent = byId.get(offer.installationId);
        const { installationId, generation, storeCode, serverId, hostname, expiresAt } = offer;
        return {
          installationId,
          generation,
          storeCode,
          serverId,
          hostname,
          expiresAt,
          status: consent && matches(offer, consent) ? "requested" : "available",
        };
      });
    return { status: 200, body: { items } };
  }
  if (method !== "POST" || segments.length !== 3 || !uuid.test(segments[2])) return { status: 404, body: { error: "route_not_found" } };
  let input;
  try {
    input = JSON.parse(rawBody ?? "");
  } catch {
    return { status: 400, body: { error: "invalid_enrollment_request" } };
  }
  if (
    !input ||
    typeof input !== "object" ||
    Object.keys(input).sort().join(",") !== "generation,serverId,storeCode" ||
    typeof input.generation !== "string" ||
    !uuid.test(input.generation) ||
    typeof input.storeCode !== "string" ||
    !identifier.test(input.storeCode) ||
    typeof input.serverId !== "string" ||
    !identifier.test(input.serverId)
  ) {
    return { status: 400, body: { error: "invalid_enrollment_request" } };
  }
  const offer = { installationId: segments[2], generation: input.generation, storeCode: input.storeCode, serverId: input.serverId };
  if (!(await repository.request(group, offer, actor, now))) return { status: 409, body: { error: "enrollment_offer_changed" } };
  return { status: 200, body: { status: "requested" } };
}
