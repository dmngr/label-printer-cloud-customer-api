import { createHash } from "node:crypto";
import { preparePilotTemplate } from "./pilot-template";
import type { TechnicianGrant } from "./technician-enrollment";
import type { DeviceRecord } from "../types";
import { parseSharedPrintRequest, PrintRequestError, templateFingerprint } from "./shared-print-request";
import { PrintRequestStore } from "../storage/print-request-store";
import type { DynamoCustomerApiStore } from "../storage/dynamo-store";
export type PrintTarget = Pick<TechnicianGrant, "group" | "store" | "installation" | "subject">;

const fail = (status: number, error: string) => ({ status, body: { error } });
export class CommissioningPrint {
  constructor(
    private readonly db: DynamoCustomerApiStore,
    private readonly prints: PrintRequestStore,
  ) {}
  private id(g: PrintTarget) {
    return (
      "commissioning-" +
      createHash("sha256")
        .update(JSON.stringify([g.group, g.store, g.installation]))
        .digest("hex")
    );
  }
  async status(g: PrintTarget, d: DeviceRecord) {
    const receipt = await this.prints.commissioningReceipt(g.group, this.id(g), d.deviceCode);
    if (!receipt) return { status: 200, body: { status: "unsent" } };
    const command = await this.db.getDeviceCommandById(receipt.id);
    return {
      status: 200,
      body: { status: command?.deviceCode === d.deviceCode ? command.status : "accepted", id: receipt.id, printRequestId: receipt.printRequestId },
    };
  }
  async submit(
    g: PrintTarget,
    d: DeviceRecord,
    value: unknown,
    expires: number,
    conditions: (prepare?: boolean) => object[],
    source: "technician" | "panel-office" | "panel-store" = "technician",
  ) {
    if (
      !value ||
      typeof value !== "object" ||
      Object.keys(value).sort().join(",") !== "expiresAtUtc,fields,printerName,templateCode,templateFingerprint"
    )
      return fail(400, "invalid_test_print");
    const previous = await this.status(g, d);
    if (previous.body.status !== "unsent") return previous;
    try {
      const job = parseSharedPrintRequest({ ...value, protocolVersion: 1, deviceCode: d.deviceCode, printRequestId: this.id(g), quantity: 1 });
      const deadline = Date.parse(job.expiresAtUtc ?? "");
      if (!Number.isFinite(deadline) || deadline <= Date.now() || deadline > Math.min(expires * 1000, Date.now() + 300000))
        return fail(409, "invalid_print_deadline");
      if (!d.printers?.some(p => p.name === job.printerName)) return fail(409, "printer_not_reported");
      let template = await this.db.findTemplateByCode(d.deviceCode, job.templateCode);
      if (!template && source === "panel-store") {
        template = await preparePilotTemplate(this.db, this.prints, g, d, job, deadline, () => conditions(true));
      }
      if (
        !template?.isActive ||
        template.width !== 55 ||
        template.height !== 25 ||
        templateFingerprint(template.width, template.height, template.layoutJson) !== job.templateFingerprint
      )
        return fail(409, "template_not_ready");
      const receipt = await this.prints.submit(
        d,
        job,
        () => this.db.getNextDeviceCommandId(),
        source + ":" + g.subject.slice(0, 16),
        () => {
          if (Date.now() >= deadline) throw new PrintRequestError(409, "print_request_expired");
          return conditions();
        },
      );
      return { status: 200, body: { status: receipt.status, id: receipt.id, printRequestId: receipt.printRequestId } };
    } catch (e) {
      if (e instanceof PrintRequestError) return fail(e.status, e.code);
      throw e;
    }
  }
}
