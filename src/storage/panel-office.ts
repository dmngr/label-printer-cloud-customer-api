import { enrollmentStorage, InstallationEnrollments } from "./installation-enrollments";
import { pilot, type Approval } from "../lib/panel-office";
const approvalTable = "DMPanelLabelNinjaOfficeApprovals";
const roleTable = "paneldelivery_users";
const str = (S: string) => ({ S });
const num = (n: number) => ({ N: String(n) });
const sessionKey = (request: string) => ({ Office: str(pilot.office), RequestId: str(request) });
const panelKey = (user: string) => ({ group: str(pilot.group), user_id: str(user) });
const enrollmentKey = (prefix: string) => ({ PartitionKey: str(prefix + "#" + pilot.group), InstallationId: str(pilot.installation) });

export class PanelOfficeDirectory {
  readonly offer: InstallationEnrollments["offer"];
  constructor(
    private readonly table: string,
    enrollments: InstallationEnrollments,
  ) {
    this.offer = enrollments.offer.bind(enrollments);
  }
  async approval(request: string, now: number) {
    const { sdk, client } = enrollmentStorage();
    const row = (
      await client.send(
        new sdk.GetItemCommand({
          TableName: approvalTable,
          Key: sessionKey(request),
          ConsistentRead: true,
          ProjectionExpression: "PanelUserId,GroupId,StoreCode,ServerId,InstallationId,ApprovedAt,SessionUntil,RevokedAt",
        }),
      )
    ).Item;
    const user = row?.PanelUserId?.S;
    const expires = Number(row?.SessionUntil?.N),
      issued = Number(row?.ApprovedAt?.N);
    if (
      !user ||
      row?.GroupId?.S !== pilot.group ||
      row.StoreCode?.S !== pilot.store ||
      row.ServerId?.S !== pilot.server ||
      row.InstallationId?.S !== pilot.installation ||
      row.RevokedAt ||
      !Number.isSafeInteger(issued) ||
      !Number.isSafeInteger(expires) ||
      expires <= now ||
      issued > now ||
      expires > issued + 900
    )
      return;
    const admin = (
      await client.send(
        new sdk.GetItemCommand({ TableName: roleTable, Key: panelKey(user), ConsistentRead: true, ProjectionExpression: "store_id,superadmin,pos" }),
      )
    ).Item;
    if (admin?.store_id?.S !== pilot.store || admin.superadmin?.BOOL !== true || (admin.pos && admin.pos.BOOL !== false)) return;
    return { user, expires, request };
  }
  conditions(a: Approval) {
    return [
      {
        ConditionCheck: {
          TableName: approvalTable,
          Key: sessionKey(a.request),
          ConditionExpression:
            "attribute_not_exists(RevokedAt) AND PanelUserId=:user AND SessionUntil=:expiry AND SessionUntil>:now AND StoreCode=:store AND GroupId=:g AND ServerId=:server AND InstallationId=:i",
          ExpressionAttributeValues: {
            ":user": str(a.user),
            ":expiry": num(a.expires),
            ":now": num(Math.floor(Date.now() / 1000)),
            ":store": str(pilot.store),
            ":g": str(pilot.group),
            ":server": str(pilot.server),
            ":i": str(pilot.installation),
          },
        },
      },
      {
        ConditionCheck: {
          TableName: roleTable,
          Key: panelKey(a.user),
          ConditionExpression: "store_id=:store AND superadmin=:yes AND (attribute_not_exists(pos) OR pos=:no)",
          ExpressionAttributeValues: { ":store": str(pilot.store), ":yes": { BOOL: true }, ":no": { BOOL: false } },
        },
      },
    ];
  }
  async requested(a: Approval, generation: string) {
    const { sdk, client } = enrollmentStorage();
    const row = (
      await client.send(
        new sdk.GetItemCommand({
          TableName: this.table,
          Key: enrollmentKey("CONSENT"),
          ConsistentRead: true,
          ProjectionExpression: "AuthorityKind,PanelRequest,PanelUserId,Generation,StoreCode,ServerId,ExpiresAt,DispatchedAt",
        }),
      )
    ).Item;
    return (
      row?.Generation?.S === generation &&
      row.StoreCode?.S === pilot.store &&
      row.ServerId?.S === pilot.server &&
      (!!row.DispatchedAt?.N ||
        (row.AuthorityKind?.S === "panel-office-v2" &&
          row.PanelRequest?.S === a.request &&
          row.PanelUserId?.S === a.user &&
          Number(row.ExpiresAt?.N) > Math.floor(Date.now() / 1000)))
    );
  }
  async connect(a: Approval, generation: string) {
    const { sdk, client } = enrollmentStorage();
    const now = Math.floor(Date.now() / 1000);
    if (a.expires <= now) return false;
    const common = { ":gen": str(generation), ":store": str(pilot.store), ":server": str(pilot.server), ":now": num(now) };
    try {
      await client.send(
        new sdk.TransactWriteItemsCommand({
          TransactItems: [
            ...this.conditions(a),
            {
              ConditionCheck: {
                TableName: this.table,
                Key: enrollmentKey("OFFER"),
                ConditionExpression: "Generation=:gen AND StoreCode=:store AND ServerId=:server AND ComputerName=:host AND ExpiresAt>:now",
                ExpressionAttributeValues: { ...common, ":host": str(pilot.hostname) },
              },
            },
            {
              Put: {
                TableName: this.table,
                Item: {
                  ...enrollmentKey("CONSENT"),
                  AuthorityKind: str("panel-office-v2"),
                  PanelUserId: str(a.user),
                  PanelRequest: str(a.request),
                  Generation: str(generation),
                  StoreCode: str(pilot.store),
                  ServerId: str(pilot.server),
                  RequestedAt: num(now),
                  ExpiresAt: num(a.expires),
                },
                ConditionExpression:
                  "attribute_not_exists(PartitionKey) OR (attribute_not_exists(DispatchedAt) AND (Generation<>:gen OR ExpiresAt<=:now))",
                ExpressionAttributeValues: { ":gen": str(generation), ":now": num(now) },
              },
            },
          ],
        }),
      );
      return true;
    } catch (e) {
      const cause = e as { name?: string; CancellationReasons?: { Code?: string }[] };
      if (
        cause.name === "TransactionCanceledException" &&
        cause.CancellationReasons?.some(r => r.Code === "ConditionalCheckFailed") &&
        cause.CancellationReasons.every(r => !r.Code || ["None", "ConditionalCheckFailed"].includes(r.Code))
      )
        return !!(await this.approval(a.request, Math.floor(Date.now() / 1000))) && this.requested(a, generation);
      throw e;
    }
  }
}
