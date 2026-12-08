import { manageOffice, officeGroup } from "./office-browser";
import { CommissioningPrint } from "./technician-print";
import { PrintRequestStore } from "../storage/print-request-store";
import type { CustomerApiOptions } from "../config";
import type { LambdaFunctionURLEvent } from "aws-lambda";
import { extractBearer, sha256Hex } from "./bearer-authorizer";
import { workforceApp, verifyTechnician } from "./technician-identity";
import { technicianEnrollment } from "./technician-enrollment";
import { jsonResponse } from "./http-results";
import { InstallationEnrollments } from "../storage/installation-enrollments";
import type { DynamoCustomerApiStore } from "../storage/dynamo-store";

export async function technicianHttp(event: LambdaFunctionURLEvent, store: DynamoCustomerApiStore, options: CustomerApiOptions) {
  const action = event.rawPath.slice("/api/v1/technician/".length);
  const office = ["approve-office-browser", "revoke-office-browser"].includes(action);
  const management = office || ["assign", "withdraw", "management-login"].includes(action);
  const app = workforceApp(process.env, management);
  const table = process.env.DM_LABEL_PRINTER_CLOUD_ENROLLMENTS_TABLE;
  if (!app || !table) return jsonResponse(503, { error: "technician_access_unconfigured" });
  if ((action === "login" || action === "management-login") && event.requestContext.http.method === "GET")
    return jsonResponse(200, { application: app.application });
  if (
    event.requestContext.http.method !== "POST" ||
    (!office && !["identity", "preview", "link", "revoke", "connect", "assign", "withdraw", "test-print", "test-status"].includes(action))
  )
    return jsonResponse(404, { error: "route_not_found" });
  const auth = extractBearer(event);
  const tech = auth.kind === "ok" ? await verifyTechnician(auth.bearer, app, undefined, office ? officeGroup : undefined) : undefined;
  if (!tech) return jsonResponse(401, { error: "technician_login_required" });
  if (action === "identity") return jsonResponse(200, { subjectId: tech.id, expires: tech.expires });
  if (event.isBase64Encoded || !event.body || Buffer.byteLength(event.body) > 4096) return jsonResponse(400, { error: "invalid_target" });
  let input;
  try {
    input = JSON.parse(event.body);
  } catch {
    return jsonResponse(400, { error: "invalid_target" });
  }
  const ownerHeader = Object.entries(event.headers ?? {}).find(([k]) => k.toLowerCase() === "x-label-ninja-group-authorization")?.[1];
  const owner =
    (action === "link" || management) && /^Bearer [A-Za-z0-9_-]{43}$/.test(ownerHeader ?? "") ? sha256Hex(ownerHeader!.slice(7)) : undefined;
  const directory = new InstallationEnrollments(table, options.customerTokensTableName);
  if (office) {
    const result = await manageOffice(action, input, tech, owner, directory, Math.floor(Date.now() / 1000));
    console.info(JSON.stringify({ event: "office_browser", action, subject: tech.id, group: officeGroup, outcome: result.status }));
    return jsonResponse(result.status, result.body);
  }
  const print = new CommissioningPrint(store, new PrintRequestStore(options), directory);
  const result = await technicianEnrollment(
    action,
    input,
    tech,
    owner,
    directory,
    {
      groups: async member => (await store.getCustomerToken(member, true))?.storeIds ?? [],
      device: code => store.getDevice(code),
      test: (g, d, job, exp) => print.submit(g, d, job, exp),
      status: (g, d) => print.status(g, d),
    },
    Math.floor(Date.now() / 1000),
  );
  const audit = input as Record<string, unknown> | null;
  if (audit && result.status < 500)
    console.info(
      JSON.stringify({
        event: "technician_enrollment",
        action,
        subject: tech.id,
        store: typeof audit.store === "string" && /^[\w.:-]{1,128}$/.test(audit.store) ? audit.store : undefined,
        outcome: result.status,
      }),
    );
  return jsonResponse(result.status, result.body);
}
