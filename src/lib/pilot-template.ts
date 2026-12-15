import { setTimeout as sleep } from "node:timers/promises";
import type { DynamoCustomerApiStore } from "../storage/dynamo-store";
import type { PrintRequestStore } from "../storage/print-request-store";
import type { DeviceRecord } from "../types";
import { matchesPilot, pilot, pilotPrinterReady } from "./panel-office";
import layout from "./pilot-template.json";
import { PrintRequestError, templateFingerprint, type SharedPrintRequest } from "./shared-print-request";
import type { PrintTarget } from "./technician-print";

// This is the fixed DM Panel commissioning layout. No catalog data is accepted from the caller.
export async function preparePilotTemplate(
  db: DynamoCustomerApiStore,
  prints: PrintRequestStore,
  g: PrintTarget,
  d: DeviceRecord,
  job: SharedPrintRequest,
  deadline: number,
  authorize: () => object[],
) {
  if (
    g.group !== pilot.group ||
    g.store !== pilot.store ||
    g.installation !== pilot.installation ||
    !matchesPilot(d, true) ||
    !pilotPrinterReady(d, Math.floor(Date.now() / 1000)) ||
    d.printRequestProtocolVersion !== 1 ||
    job.deviceCode !== d.deviceCode ||
    job.printerName !== "OCBP-401DT" ||
    job.templateCode !== layout.code ||
    layout.width !== 55 ||
    layout.height !== 25 ||
    templateFingerprint(layout.width, layout.height, layout.layoutJson) !== job.templateFingerprint
  )
    throw new PrintRequestError(409, "template_not_ready");

  const checkDeadline = () => {
    if (Date.now() + 3000 >= deadline) throw new PrintRequestError(409, "approval_expiring");
  };
  checkDeadline();
  await prints.prepareTemplateOnce(g.group, job, async marker => {
    const id = await db.getNextDeviceCommandId();
    const now = new Date();
    await db.putPendingDeviceCommand(
      {
        id,
        deviceCode: d.deviceCode,
        installationId: g.installation,
        group: g.group,
        storeCode: g.store,
        commandType: "upsert-template",
        requestedAtUtc: now.toISOString(),
        requestedAtEpochSeconds: Math.floor(now.getTime() / 1000),
        requestedBy: "panel-store:" + g.subject.slice(0, 16),
        payloadJson: JSON.stringify({
          Id: null,
          Code: layout.code,
          Name: layout.name,
          PrinterName: job.printerName,
          Width: layout.width,
          Height: layout.height,
          LayoutJson: layout.layoutJson,
        }),
      },
      () => {
        checkDeadline();
        return [marker(id), ...authorize()];
      },
    );
  });

  // Wait for the agent to mirror the actual layout. An accepted update isn't a print receipt.
  const stop = Date.now() + 12000;
  for (let attempt = 0; attempt < 12 && Date.now() < stop; attempt++) {
    await sleep(1000);
    checkDeadline();
    const template = await db.findTemplateByCode(d.deviceCode, job.templateCode);
    if (template) {
      const current = await db.getDevice(d.deviceCode, true);
      if (
        !current ||
        !matchesPilot(current, true) ||
        current.printRequestProtocolVersion !== 1 ||
        !pilotPrinterReady(current, Math.floor(Date.now() / 1000))
      )
        throw new PrintRequestError(409, "printer_not_ready");
      return template;
    }
  }
  throw new PrintRequestError(409, "template_sync_pending");
}
