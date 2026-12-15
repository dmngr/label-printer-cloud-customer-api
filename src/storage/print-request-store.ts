/** Durable cloud acceptance receipt + command in ONE transaction. Receipts live
 * under a disjoint CounterName prefix in the existing counters table, without
 * TTL: command/history cleanup must not re-enable execution. Unused monotonic
 * IDs after a race are harmless. A lost transaction response is reconciled with
 * a strongly consistent receipt read; errors without evidence stay errors.
 */
import { createHash } from "node:crypto";
import type { CustomerApiOptions } from "../config";
import type { DeviceRecord } from "../types";
import { PrintRequestError, printIntentFingerprint, type SharedPrintRequest } from "../lib/shared-print-request";
import { attributeDeliveryWrites } from "../push-delivery";
type Item = Record<string, { S?: string; N?: string }>;
interface Sdk {
  DynamoDBClient: new (options: object) => { send(command: unknown): Promise<{ Item?: Item }> };
  GetItemCommand: new (input: object) => unknown;
  TransactWriteItemsCommand: new (input: object) => unknown;
}
let runtime: { sdk: Sdk; client: InstanceType<Sdk["DynamoDBClient"]> } | undefined;
function aws(): NonNullable<typeof runtime> {
  if (!runtime) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const sdk = require("@aws-sdk/client-dynamodb") as Sdk;
    runtime = { sdk, client: new sdk.DynamoDBClient({}) };
  }
  return runtime;
}
export interface PrintRequestReceipt {
  id: number;
  printRequestId: string;
  deviceCode: string;
  status: "Pending";
  requestedAtUtc: string;
  commandType: "print-request";
  replayed: boolean;
}
export class PrintRequestStore {
  constructor(private readonly options: CustomerApiOptions) {}
  private receiptKey(group: string, id: string) {
    return "PrintRequestV1:" + createHash("sha256").update(group + "\n" + id).digest("hex");
  }
  async commissioningReceipt(group: string, id: string, deviceCode: string): Promise<PrintRequestReceipt | undefined> {
    const { sdk, client } = aws();
    const response = await client.send(new sdk.GetItemCommand({
      TableName: this.options.countersTableName,
      Key: { CounterName: { S: this.receiptKey(group, id) } },
      ConsistentRead: true,
    }));
    if (!response.Item) return undefined;
    const receipt = JSON.parse(response.Item.ResponseJson.S!) as PrintRequestReceipt;
    if (receipt.printRequestId !== id || receipt.deviceCode !== deviceCode || !Number.isSafeInteger(receipt.id)) {
      throw new Error("Stored print receipt mismatch");
    }
    return receipt;
  }
  // Separate subkey of the same request. A lost response or two concurrent clicks
  // must not enqueue two template updates, nor consume the actual print receipt.
  async prepareTemplateOnce(group: string, job: SharedPrintRequest, enqueue: (marker: (id: number) => object) => Promise<void>) {
    const { sdk, client } = aws();
    const TableName = this.options.countersTableName;
    const CounterName = { S: this.receiptKey(group, job.printRequestId) + ":template" };
    const accepted = async () => {
      const { Item } = await client.send(new sdk.GetItemCommand({ TableName, Key: { CounterName }, ConsistentRead: true }));
      if (!Item) return false;
      if (Item.TargetDevice?.S !== job.deviceCode || Item.Fingerprint?.S !== job.templateFingerprint ||
          Item.TemplateCode?.S !== job.templateCode || !Number.isSafeInteger(Number(Item.CommandId?.N)) || Number(Item.CommandId?.N) < 1)
        throw new PrintRequestError(409, "commissioning_template_conflict");
      return true;
    };
    if (await accepted()) return;
    try {
      await enqueue(id => ({
        Put: {
          TableName,
          Item: {
            CounterName, TargetDevice: { S: job.deviceCode }, Fingerprint: { S: job.templateFingerprint },
            TemplateCode: { S: job.templateCode }, CommandId: { N: String(id) },
          },
          ConditionExpression: "attribute_not_exists(CounterName)",
        },
      }));
    } catch (error) {
      if (!(await accepted())) throw error;
    }
  }

  async submit(
    device: DeviceRecord,
    request: SharedPrintRequest,
    allocate: () => Promise<number>,
    requestedBy: string,
    authorizeCommit?: () => object[],
  ): Promise<PrintRequestReceipt> {
    if (request.deviceCode !== device.deviceCode) throw new PrintRequestError(409, "print_request_destination_conflict");
    const name = this.receiptKey(device.storeId, request.printRequestId);
    const fingerprint = printIntentFingerprint(request);
    const { sdk, client } = aws();
    const read = async (): Promise<PrintRequestReceipt | undefined> => {
      const found = await client.send(
        new sdk.GetItemCommand({ TableName: this.options.countersTableName, Key: { CounterName: { S: name } }, ConsistentRead: true }),
      );
      if (!found.Item) return undefined;
      if (found.Item.Fingerprint?.S !== fingerprint) throw new PrintRequestError(409, "print_request_conflict");
      return { ...(JSON.parse(found.Item.ResponseJson.S!) as PrintRequestReceipt), replayed: true };
    };
    const replay = await read();
    if (replay) return replay;
    if (device.printRequestProtocolVersion !== 1) throw new PrintRequestError(409, "print_request_agent_update_required");
    if (request.expiresAtUtc && Date.parse(request.expiresAtUtc) <= Date.now()) throw new PrintRequestError(409, "print_request_expired");
    const id = await allocate();
    const now = new Date().toISOString();
    const receipt: PrintRequestReceipt = {
      id,
      printRequestId: request.printRequestId,
      deviceCode: device.deviceCode,
      status: "Pending",
      requestedAtUtc: now,
      commandType: "print-request",
      replayed: false,
    };
    const command: Item = {
      Id: { N: String(id) },
      DeviceCode: { S: device.deviceCode },
      StoreCode: { S: device.storeCode },
      CommandType: { S: "print-request" },
      PayloadJson: { S: JSON.stringify(request) },
      Status: { S: "Pending" },
      RequestedBy: { S: requestedBy },
      RequestedAtUtc: { S: now },
      RequestedAtEpochSeconds: { N: String(Math.floor(Date.parse(now) / 1000)) },
      PrintRequestProtocolVersion: { N: "1" },
      DeviceStatusRequestedKey: { S: `Pending#${now}#${String(id).padStart(20, "0")}` },
    };
    const liveDevice = await client.send(new sdk.GetItemCommand({ TableName: this.options.devicesTableName,
      Key: { DeviceCode: { S: device.deviceCode } }, ConsistentRead: true }));
    if (!liveDevice.Item || liveDevice.Item.Group?.S !== device.storeId || liveDevice.Item.StoreCode?.S !== device.storeCode
      || (liveDevice.Item.InstallationId?.S ?? null) !== device.installationId)
      throw new PrintRequestError(409, "print_request_destination_conflict");
    const prepared = attributeDeliveryWrites(command, liveDevice.Item, { devices: this.options.devicesTableName, inbox: this.options.deliveryInboxTableName || "" });
    try {
      await client.send(
        new sdk.TransactWriteItemsCommand({
          TransactItems: [
            {
              Put: {
                TableName: this.options.countersTableName,
                Item: { CounterName: { S: name }, Fingerprint: { S: fingerprint }, ResponseJson: { S: JSON.stringify(receipt) } },
                ConditionExpression: "attribute_not_exists(CounterName)",
              },
            },
            { Put: { TableName: this.options.deviceCommandsTableName, Item: prepared.command, ConditionExpression: "attribute_not_exists(Id)" } },
            ...prepared.extra,
            ...(authorizeCommit?.() ?? []),
          ],
        }),
      );
    } catch (error) {
      const committed = await read();
      if (committed) return committed;
      const cancellation = error as {name?:string;CancellationReasons?: {Code?:string}[]};
      if (authorizeCommit && cancellation.name === "TransactionCanceledException" &&
          cancellation.CancellationReasons?.some(reason => reason.Code === "ConditionalCheckFailed") &&
          cancellation.CancellationReasons.every(reason => !reason.Code || ["None","ConditionalCheckFailed"].includes(reason.Code))) {
        throw new PrintRequestError(409,"commissioning_target_or_access_changed");
      }
      throw error;
    }
    return receipt;
  }
}
