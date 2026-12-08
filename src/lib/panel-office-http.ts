import type { LambdaFunctionURLEvent } from "aws-lambda";
import type { CustomerApiOptions } from "../config";
import type { DynamoCustomerApiStore } from "../storage/dynamo-store";
import { InstallationEnrollments } from "../storage/installation-enrollments";
import { PanelOfficeDirectory } from "../storage/panel-office";
import { PrintRequestStore } from "../storage/print-request-store";
import type { extractBearer } from "./bearer-authorizer";
import { jsonResponse } from "./http-results";
import { officePath, panelOffice } from "./panel-office";
import { CommissioningPrint } from "./technician-print";

export async function handlePanelOffice(
  event: LambdaFunctionURLEvent,
  auth: ReturnType<typeof extractBearer>,
  store: DynamoCustomerApiStore,
  options: CustomerApiOptions,
) {
  const reply = (status: number, body: object) => {
    const r = jsonResponse(status, body);
    return { ...r, headers: { ...r.headers, "Cache-Control": "no-store" } };
  };
  if (auth.kind !== "ok" || !auth.bearer.startsWith("office2.")) return reply(401, { error: "office_approval_required" });
  if (!event.rawPath.startsWith(officePath)) return reply(403, { error: "office_route_forbidden" });
  if (event.isBase64Encoded || event.rawQueryString || (event.body && Buffer.byteLength(event.body) > 256))
    return reply(400, { error: "invalid_office_request" });
  const table = process.env.DM_LABEL_PRINTER_CLOUD_ENROLLMENTS_TABLE;
  if (!table) return reply(503, { error: "office_unconfigured" });
  const directory = new PanelOfficeDirectory(table, new InstallationEnrollments(table, options.customerTokensTableName));
  const print = new CommissioningPrint(store, new PrintRequestStore(options));
  const result = await panelOffice(
    event.requestContext.http.method,
    event.rawPath,
    auth.bearer,
    event.body,
    directory,
    {
      device: code => store.getDevice(code),
      status: (g, d) => print.status(g, d),
      print: (g, d, job, exp, a) => print.submit(g, d, job, exp, () => directory.conditions(a), "panel-office"),
    },
    Math.floor(Date.now() / 1000),
  );
  return reply(result.status, result.body);
}
