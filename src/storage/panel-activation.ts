import { randomUUID } from "node:crypto";
import { enrollmentStorage, type InstallationEnrollments } from "./installation-enrollments";
import { pilot } from "../lib/panel-office";
import { publishPanelActivation } from "../lib/panel-activation-publisher";
import { panelReply } from "../lib/panel-store-request";

// A supportable request, never a consent. The enrollment issuer only consumes CONSENT records.
export const activationPartition = `PANEL-ACTIVATION#${pilot.group}#${pilot.store}`;
const key = (partition: string) => ({ PartitionKey: { S: partition }, InstallationId: { S: pilot.installation } });
const roleKey = (user: string) => ({ group: { S: pilot.group }, user_id: { S: user } });
const generationPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export async function panelStoreAdmin(group: string, store: string, user: string) {
  const { sdk, client } = enrollmentStorage();
  const role = (
    await client.send(
      new sdk.GetItemCommand({
        TableName: "paneldelivery_users",
        Key: { group: { S: group }, user_id: { S: user } },
        ConsistentRead: true,
        ProjectionExpression: "store_id,superadmin,pos",
      }),
    )
  ).Item;
  return role?.store_id?.S === store && role.superadmin?.BOOL === true && (!role.pos || role.pos.BOOL === false);
}

export async function firstActivation(
  table: string,
  directory: Pick<InstallationEnrollments, "offer">,
  user: string,
  action: string,
  generation?: string,
  publish = publishPanelActivation,
) {
  if (action !== "preview" && action !== "activate") return panelReply(503, { error: "panel_integration_unconfigured" });
  const { sdk, client } = enrollmentStorage();
  if (!(await panelStoreAdmin(pilot.group, pilot.store, user))) return panelReply(403, { error: "panel_access_required" });
  const offer = await directory.offer(pilot.group, pilot.installation);
  const now = Math.floor(Date.now() / 1000);
  if (
    !offer ||
    offer.installationId !== pilot.installation ||
    offer.hostname.toLowerCase() !== pilot.hostname ||
    offer.serverId !== pilot.server ||
    offer.storeCode !== pilot.store ||
    !generationPattern.test(offer.generation) ||
    !Number.isSafeInteger(offer.expiresAt) ||
    offer.expiresAt <= now + 5 ||
    (action === "activate" && offer.generation !== generation)
  )
    return panelReply(409, { error: "no_matching_offer" });
  const pendingRequest = async () => {
    const row = (
      await client.send(
        new sdk.GetItemCommand({
          TableName: table,
          Key: key(activationPartition),
          ConsistentRead: true,
          ProjectionExpression: "RequestId,StoreCode,ServerId,ComputerName,Generation,ExpiresAt,RequestedBy",
        }),
      )
    ).Item;
    if (
      row?.Generation?.S === offer.generation &&
      row.StoreCode?.S === pilot.store &&
      row.ServerId?.S === pilot.server &&
      row.ComputerName?.S === pilot.hostname &&
      row.RequestedBy?.S &&
      generationPattern.test(row.RequestId?.S ?? "") &&
      Number(row.ExpiresAt?.N) > Math.floor(Date.now() / 1000)
    )
      return row.RequestId.S;
    return undefined;
  };
  const pending = async (requestId: string) => {
    if (action === "activate") {
      const state = await publish(requestId);
      if (state === "ready") return panelReply(200, { status: "activation_ready" });
      if (state === "conflict") return panelReply(409, { error: "activation_destination_conflict" });
    }
    return panelReply(200, { status: "activation_pending", requestId, generation: offer.generation });
  };
  const prior = await pendingRequest();
  if (prior) return pending(prior);
  if (action === "preview")
    return panelReply(200, { status: "activation_available", generation: offer.generation, store: pilot.store, hostname: pilot.hostname });
  const requestId = randomUUID();
  try {
    await client.send(
      new sdk.TransactWriteItemsCommand({
        TransactItems: [
          {
            ConditionCheck: {
              TableName: "paneldelivery_users",
              Key: roleKey(user),
              ConditionExpression: "store_id=:store AND superadmin=:yes AND (attribute_not_exists(pos) OR pos=:no)",
              ExpressionAttributeValues: { ":store": { S: pilot.store }, ":yes": { BOOL: true }, ":no": { BOOL: false } },
            },
          },
          {
            ConditionCheck: {
              TableName: table,
              Key: key("OFFER#" + pilot.group),
              ConditionExpression: "Generation=:gen AND StoreCode=:store AND ServerId=:server AND ComputerName=:host AND ExpiresAt>:now",
              ExpressionAttributeValues: {
                ":gen": { S: offer.generation },
                ":store": { S: pilot.store },
                ":server": { S: pilot.server },
                ":host": { S: pilot.hostname },
                ":now": { N: String(Math.floor(Date.now() / 1000)) },
              },
            },
          },
          {
            Update: {
              TableName: table,
              Key: key(activationPartition),
              UpdateExpression:
                "SET RequestId=:id, RequestedBy=:user, Generation=:gen, StoreCode=:store, ServerId=:server, ComputerName=:host, RequestedAt=:now, ExpiresAt=:expiry",
              ConditionExpression: "attribute_not_exists(PartitionKey) OR ExpiresAt<=:now OR Generation<>:gen",
              ExpressionAttributeValues: {
                ":id": { S: requestId },
                ":user": { S: user },
                ":gen": { S: offer.generation },
                ":store": { S: pilot.store },
                ":server": { S: pilot.server },
                ":host": { S: pilot.hostname },
                ":now": { N: String(now) },
                ":expiry": { N: String(now + 900) },
              },
            },
          },
        ],
      }),
    );
    return pending(requestId);
  } catch (error) {
    const cause = error as { name?: string; CancellationReasons?: { Code?: string }[] };
    if (
      cause.name !== "TransactionCanceledException" ||
      !cause.CancellationReasons?.some(x => x.Code === "ConditionalCheckFailed") ||
      !cause.CancellationReasons.every(x => !x.Code || ["None", "ConditionalCheckFailed"].includes(x.Code))
    )
      throw error;
    // Only the request-key collision can be a successful concurrent submission.
    if (cause.CancellationReasons[2]?.Code === "ConditionalCheckFailed" && cause.CancellationReasons.slice(0, 2).every(x => x.Code === "None")) {
      const existing = await pendingRequest();
      if (existing) return pending(existing);
    }
    return panelReply(409, { error: "offer_or_role_changed" });
  }
}
