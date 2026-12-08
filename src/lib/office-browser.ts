import { sha256Hex } from "./bearer-authorizer";
import type { TechnicianIdentity } from "./technician-identity";

export const officeGroup = "crats";
const requestPattern = /^office1\.([1-9][0-9]{9})\.([0-9a-f]{64})$/;
const browserPattern = /^office1\.([1-9][0-9]{9})\.[A-Za-z0-9_-]{43}$/;
interface OfficeDirectory {
  approveOffice(request: string, member: string, subject: string, expires: number): Promise<boolean>;
  revokeOffice(request: string, member: string, subject: string): Promise<boolean>;
  officeSession(request: string): Promise<{ member: string; expires: number } | undefined>;
}
export async function manageOffice(
  action: string,
  input: unknown,
  tech: TechnicianIdentity,
  owner: string | undefined,
  directory: OfficeDirectory,
  now: number,
) {
  if (
    !input ||
    typeof input !== "object" ||
    !("group" in input) ||
    input.group !== officeGroup ||
    !("request" in input) ||
    typeof input.request !== "string" ||
    Object.keys(input).length !== 2
  )
    return { status: 400, body: { error: "invalid_office_request" } };
  const match = requestPattern.exec(input.request);
  if (!match || !owner || tech.expires <= now) return { status: 403, body: { error: "office_approval_denied" } };
  if (action === "revoke-office-browser") {
    const revoked = await directory.revokeOffice(input.request, owner, tech.id);
    return { status: revoked ? 200 : 403, body: { status: revoked ? "revoked" : "denied" } };
  }
  if (action !== "approve-office-browser" || Number(match[1]) <= now || Number(match[1]) > now + 300)
    return { status: 400, body: { error: "office_request_expired_or_invalid" } };
  const expires = Math.min(tech.expires, now + 900);
  const added = await directory.approveOffice(input.request, owner, tech.id, expires);
  return added
    ? { status: 200, body: { status: "approved", group: officeGroup, expires } }
    : { status: 403, body: { error: "office_approval_denied_or_already_used" } };
}
export async function resolveOffice(bearer: string, directory: OfficeDirectory, groups: (member: string) => Promise<string[]>, now: number) {
  const match = browserPattern.exec(bearer);
  if (!match || Number(match[1]) > now + 300 || Number(match[1]) + 900 <= now) return;
  const row = await directory.officeSession("office1." + match[1] + "." + sha256Hex(bearer));
  if (!row || row.expires <= now || !(await groups(row.member)).includes(officeGroup)) return;
  return { expires: row.expires, group: officeGroup };
}
