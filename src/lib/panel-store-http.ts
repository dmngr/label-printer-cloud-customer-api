import { panelOrphans } from "./panel-orphans";
import type { APIGatewayProxyEvent } from "aws-lambda";
import { loadOptions } from "../config";
import { DynamoCustomerApiStore } from "../storage/dynamo-store";
import { InstallationEnrollments } from "../storage/installation-enrollments";
import { PrintRequestStore } from "../storage/print-request-store";
import { PanelStoreDirectory } from "../storage/panel-store";
import { officePath, panelDeviceAction, pilot } from "./panel-office";
import { panelReply as reply, panelStoreRequest } from "./panel-store-request";
import { firstActivation } from "../storage/panel-activation";
import { panelGrantReference } from "./panel-service-credential";
import { CommissioningPrint } from "./technician-print";

export async function handlePanelStore(event: APIGatewayProxyEvent) {
  try {
    const req = await panelStoreRequest(event);
    if (req.error) return req.error;
    const table = process.env.DM_LABEL_PRINTER_CLOUD_ENROLLMENTS_TABLE;
    if (!table) return reply(503, { error: "panel_integration_unconfigured" });
    const options = loadOptions();
    const directory = new InstallationEnrollments(table, options.customerTokensTableName);
    const store = new DynamoCustomerApiStore(options);
    if (req.action.startsWith("orphan-")) return await panelOrphans(req, table, directory, code => store.getDevice(code, true));
    const db = new PanelStoreDirectory(table, directory);
    const authorize = async () => {
      const hash = await panelGrantReference();
      return hash && db.authorize(req.user, hash, req.action.startsWith("test-"), Math.floor(Date.now() / 1000));
    };
    let actor = await authorize();
    if (!actor) {
      if (req.action !== "preview" && req.action !== "activate") return reply(403, { error: "store_or_integration_access_required" });
      const activation = await firstActivation(table, directory, req.user, req.action, req.generation);
      if (req.action !== "activate" || activation.statusCode !== 200 || JSON.parse(activation.body).status !== "activation_ready") return activation;
      actor = await authorize();
      if (!actor) return reply(403, { error: "store_or_integration_access_required" });
    }
    const action = req.action === "activate" ? "connect" : req.action;
    const now = Math.floor(Date.now() / 1000);
    const print = new CommissioningPrint(store, new PrintRequestStore(options));
    const result = await panelDeviceAction(
      officePath + "/" + action,
      req.generation ? JSON.stringify({ generation: req.generation }) : undefined,
      actor,
      db,
      {
        storeSession: true,
        device: code => store.getDevice(code, true),
        status: (g, d) => print.status(g, d),
        print: (g, d, job, expires, a) => print.submit(g, d, job, expires, prepare => db.conditions(a, prepare), "panel-store"),
      },
      now,
    );
    console.info(JSON.stringify({ operation: req.action, account: req.user, store: pilot.store, server: pilot.server, outcome: result.status }));
    return reply(result.status, result.body);
  } catch {
    return reply(503, { error: "panel_integration_unavailable" });
  }
}
