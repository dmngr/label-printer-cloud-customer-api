import { enrollmentStorage, InstallationEnrollments } from "./installation-enrollments";
import { pilot, type PanelActor } from "../lib/panel-office";

export const gateway = "tp61myc63b";
export const systemId = "dm-panel-kds-" + gateway;
export const grantsTable = "DMLabelPrinterCloudSystemsGrants";
const connectScope = "commission:kds:" + pilot.installation;
const printScope = "commission:test-print:" + pilot.installation;
const grantsProjection = "SystemId,#grp,StoreCodes,Scopes,Enabled,Revision,ExpiresAtUtc";
const str = (S: string) => ({ S });
const num = (n: number) => ({ N: String(n) });
const key = (prefix: string) => ({ PartitionKey: str(prefix + "#" + pilot.group), InstallationId: str(pilot.installation) });

export interface PanelSession extends PanelActor {
  revision: number;
  grantHash: string;
  scope: string;
}

export class PanelStoreDirectory {
  readonly offer: InstallationEnrollments["offer"];
  constructor(
    private readonly table: string,
    directory: InstallationEnrollments,
  ) {
    this.offer = directory.offer.bind(directory);
  }

  async authorize(user: string, grantHash: string, printing: boolean, now: number): Promise<PanelSession | undefined> {
    const { sdk, client } = enrollmentStorage();
    const [grant, role] = await Promise.all([
      client.send(
        new sdk.GetItemCommand({
          TableName: grantsTable,
          Key: { TokenHash: str(grantHash) },
          ConsistentRead: true,
          ProjectionExpression: grantsProjection,
          ExpressionAttributeNames: { "#grp": "Group" },
        }),
      ),
      client.send(
        new sdk.GetItemCommand({
          TableName: "paneldelivery_users",
          Key: { group: str(pilot.group), user_id: str(user) },
          ConsistentRead: true,
          ProjectionExpression: "store_id,superadmin,pos",
        }),
      ),
    ]);
    const row = grant.Item;
    const stores = (row?.StoreCodes as { L?: { S?: string }[] } | undefined)?.L;
    const scopes = (row?.Scopes as { L?: { S?: string }[] } | undefined)?.L;
    const scope = printing ? printScope : connectScope;
    const revision = Number(row?.Revision?.N);
    const expiry = row?.ExpiresAtUtc?.S ?? "";
    const until = Math.floor(Date.parse(expiry) / 1000);
    if (
      !row ||
      row.Enabled?.BOOL !== true ||
      row.SystemId?.S !== systemId ||
      row.Group?.S !== pilot.group ||
      stores?.length !== 1 ||
      stores[0].S !== pilot.store ||
      !scopes?.some(v => v.S === scope) ||
      !Number.isSafeInteger(revision) ||
      revision < 1 ||
      !Number.isSafeInteger(until) ||
      until <= now ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(expiry) ||
      role.Item?.store_id?.S !== pilot.store ||
      role.Item.superadmin?.BOOL !== true ||
      (role.Item.pos && role.Item.pos.BOOL !== false)
    )
      return;
    return { user, expires: Math.min(until, now + 120), grantHash, revision, scope };
  }

  conditions(a: PanelSession) {
    return [
      {
        ConditionCheck: {
          TableName: grantsTable,
          Key: { TokenHash: str(a.grantHash) },
          ConditionExpression:
            "Enabled=:yes AND SystemId=:sys AND #grp=:g AND StoreCodes=:stores AND contains(Scopes,:scope) AND Revision=:rev AND ExpiresAtUtc>:now",
          ExpressionAttributeNames: { "#grp": "Group" },
          ExpressionAttributeValues: {
            ":yes": { BOOL: true },
            ":sys": str(systemId),
            ":g": str(pilot.group),
            ":stores": { L: [str(pilot.store)] },
            ":scope": str(a.scope),
            ":rev": num(a.revision),
            ":now": str(new Date().toISOString().slice(0, 19) + "Z"),
          },
        },
      },
      {
        ConditionCheck: {
          TableName: "paneldelivery_users",
          Key: { group: str(pilot.group), user_id: str(a.user) },
          ConditionExpression: "store_id=:store AND superadmin=:yes AND (attribute_not_exists(pos) OR pos=:no)",
          ExpressionAttributeValues: { ":store": str(pilot.store), ":yes": { BOOL: true }, ":no": { BOOL: false } },
        },
      },
    ];
  }

  async requested(a: PanelSession, generation: string) {
    const { sdk, client } = enrollmentStorage();
    const row = (
      await client.send(
        new sdk.GetItemCommand({
          TableName: this.table,
          Key: key("CONSENT"),
          ConsistentRead: true,
          ProjectionExpression: "Generation,AuthorityKind,StoreCode,ServerId,PanelUserId,IntegrationHash,GrantRevision,ExpiresAt,DispatchedAt",
        }),
      )
    ).Item;
    return (
      row?.Generation?.S === generation &&
      row.StoreCode?.S === pilot.store &&
      row.ServerId?.S === pilot.server &&
      (!!row.DispatchedAt?.N ||
        (row.AuthorityKind?.S === "panel-store-v1" &&
          row.PanelUserId?.S === a.user &&
          row.IntegrationHash?.S === a.grantHash &&
          Number(row.GrantRevision?.N) === a.revision &&
          Number(row.ExpiresAt?.N) > Date.now() / 1000))
    );
  }

  async connect(a: PanelSession, generation: string) {
    const { sdk, client } = enrollmentStorage();
    const now = Math.floor(Date.now() / 1000);
    if (a.scope !== connectScope || a.expires <= now) return false;
    try {
      await client.send(
        new sdk.TransactWriteItemsCommand({
          TransactItems: [
            ...this.conditions(a),
            {
              ConditionCheck: {
                TableName: this.table,
                Key: key("OFFER"),
                ConditionExpression: "Generation=:gen AND StoreCode=:store AND ServerId=:server AND ComputerName=:host AND ExpiresAt>:now",
                ExpressionAttributeValues: {
                  ":gen": str(generation),
                  ":store": str(pilot.store),
                  ":server": str(pilot.server),
                  ":host": str(pilot.hostname),
                  ":now": num(now),
                },
              },
            },
            {
              Put: {
                TableName: this.table,
                Item: {
                  ...key("CONSENT"),
                  AuthorityKind: str("panel-store-v1"),
                  Generation: str(generation),
                  PanelUserId: str(a.user),
                  IntegrationHash: str(a.grantHash),
                  GrantRevision: num(a.revision),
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
        cause.name !== "TransactionCanceledException" ||
        !cause.CancellationReasons?.some(r => r.Code === "ConditionalCheckFailed") ||
        !cause.CancellationReasons.every(r => !r.Code || ["ConditionalCheckFailed", "None"].includes(r.Code))
      )
        throw e;
      const live = await this.authorize(a.user, a.grantHash, false, Math.floor(Date.now() / 1000));
      return !!live && live.revision === a.revision && this.requested(live, generation);
    }
  }
}
