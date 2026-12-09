import type { APIGatewayProxyEvent } from "aws-lambda";
import { loadOptions } from "../config";
import { DynamoCustomerApiStore } from "../storage/dynamo-store";
import { InstallationEnrollments } from "../storage/installation-enrollments";
import { PrintRequestStore } from "../storage/print-request-store";
import { PanelStoreDirectory } from "../storage/panel-store";
import { officePath, panelDeviceAction, pilot } from "./panel-office";
import { panelReply as reply, panelStoreRequest } from "./panel-store-request";
import { panelGrantReference } from "./panel-service-credential";
import { CommissioningPrint } from "./technician-print";

export async function handlePanelStore(event: APIGatewayProxyEvent) {
  try {
    const req = await panelStoreRequest(event);
    if (req.error) return req.error;
    const table = process.env.DM_LABEL_PRINTER_CLOUD_ENROLLMENTS_TABLE;
    const hash = await panelGrantReference();
    if (!table || !hash) return reply(503, { error: "panel_integration_unconfigured" });
    const options = loadOptions();
    const store = new DynamoCustomerApiStore(options);
    const db = new PanelStoreDirectory(table, new InstallationEnrollments(table, options.customerTokensTableName));
    const now = Math.floor(Date.now() / 1000);
    const actor = await db.authorize(req.user, hash, req.action.startsWith("test-"), now);
    if (!actor) return reply(403, { error: "store_or_integration_access_required" });
    const print = new CommissioningPrint(store, new PrintRequestStore(options));
    const result = await panelDeviceAction(
      officePath + "/" + req.action,
      req.generation ? JSON.stringify({ generation: req.generation }) : undefined,
      actor,
      db,
      {
        device: code => store.getDevice(code),
        status: (g, d) => print.status(g, d),
        print: (g, d, job, expires, a) => print.submit(g, d, job, expires, () => db.conditions(a), "panel-store"),
      },
      now,
    );
    console.info(JSON.stringify({ operation: req.action, account: req.user, store: pilot.store, server: pilot.server, outcome: result.status }));
    return reply(result.status, result.body);
  } catch {
    return reply(503, { error: "panel_integration_unavailable" });
  }
}
