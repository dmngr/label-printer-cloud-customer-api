import { enrollmentStorage, InstallationEnrollments } from "./installation-enrollments";
import { pilot, type PanelActor } from "../lib/panel-office";

export const gateway = "tp61myc63b";
export const systemId = "dm-panel-kds-" + gateway;
export const grantsTable = "DMLabelPrinterCloudSystemsGrants";
const grantsProjection = "SystemId,#grp,StoreCodes,Scopes,Enabled,Revision,ExpiresAtUtc";
const str = (S: string) => ({ S });
const num = (n: number) => ({ N: String(n) });
export type PanelTarget = Pick<typeof pilot, "group" | "store" | "server" | "hostname" | "installation">;

export interface PanelSession extends PanelActor {
  revision: number;
  grantHash: string;
  scope: string;
}

export async function panelDelegation(group: string, store: string, grantHash: string, now: number) {
  const { sdk, client } = enrollmentStorage();
  const response = await client.send(
    new sdk.GetItemCommand({
      TableName: grantsTable,
      Key: { TokenHash: str(grantHash) },
      ConsistentRead: true,
      ProjectionExpression: grantsProjection,
      ExpressionAttributeNames: { "#grp": "Group" },
    }),
  );
  const row = response.Item;
  const stores = (row?.StoreCodes as { L?: { S?: string }[] } | undefined)?.L;
  const scopes = row?.Scopes?.L?.map(value => value.S);
  const revision = Number(row?.Revision?.N),
    expiry = row?.ExpiresAtUtc?.S ?? "";
  const until = Math.floor(Date.parse(expiry) / 1000);
  if (
    !row ||
    row.Enabled?.BOOL !== true ||
    row.SystemId?.S !== systemId ||
    row.Group?.S !== group ||
    stores?.length !== 1 ||
    stores[0].S !== store ||
    !scopes ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    !Number.isSafeInteger(until) ||
    until <= now ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(expiry)
  )
    return;
  return { scopes, revision, until };
}

export class PanelStoreDirectory {
  readonly offer: InstallationEnrollments["offer"];
  constructor(
    private readonly table: string,
    directory: InstallationEnrollments,
    private readonly target: PanelTarget = pilot,
    private readonly authorityKind: "panel-store-v1" | "panel-inventory-v1" | "panel-chain-v1" = "panel-store-v1",
  ) {
    this.offer = directory.offer.bind(directory);
  }

  private key(prefix: string) {
    return { PartitionKey: str(prefix + "#" + this.target.group), InstallationId: str(this.target.installation) };
  }

  async authorize(user: string, grantHash: string, printing: boolean, now: number): Promise<PanelSession | undefined> {
    const { sdk, client } = enrollmentStorage();
    const [grant, role] = await Promise.all([
      panelDelegation(this.target.group, this.target.store, grantHash, now),
      client.send(
        new sdk.GetItemCommand({
          TableName: "paneldelivery_users",
          Key: { group: str(this.target.group), user_id: str(user) },
          ConsistentRead: true,
          ProjectionExpression: "store_id,superadmin,pos",
        }),
      ),
    ]);
    const exact =
      (printing ? "commission:test-print:" : this.authorityKind === "panel-chain-v1" ? "commission:unassigned:" : "commission:kds:") +
      this.target.installation;
    const scope = !printing && this.authorityKind === "panel-chain-v1" && !grant?.scopes.includes(exact) ? "commission:unassigned" : exact;
    if (
      !grant?.scopes.includes(scope) ||
      role.Item?.store_id?.S !== this.target.store ||
      role.Item.superadmin?.BOOL !== true ||
      (role.Item.pos && role.Item.pos.BOOL !== false)
    )
      return;
    return { user, expires: Math.min(grant.until, now + 120), grantHash, revision: grant.revision, scope };
  }

  conditions(a: PanelSession, prepare = false) {
    return [
      {
        ConditionCheck: {
          TableName: grantsTable,
          Key: { TokenHash: str(a.grantHash) },
          ConditionExpression:
            "Enabled=:yes AND SystemId=:sys AND #grp=:g AND StoreCodes=:stores AND contains(Scopes,:scope) AND Revision=:rev AND ExpiresAtUtc>:now" +
            (prepare ? " AND contains(Scopes,:kds)" : ""),
          ExpressionAttributeNames: { "#grp": "Group" },
          ExpressionAttributeValues: {
            ":yes": { BOOL: true },
            ":sys": str(systemId),
            ":g": str(this.target.group),
            ":stores": { L: [str(this.target.store)] },
            ":scope": str(a.scope),
            ...(prepare && { ":kds": str("commission:kds:" + this.target.installation) }),
            ":rev": num(a.revision),
            ":now": str(new Date().toISOString().slice(0, 19) + "Z"),
          },
        },
      },
      this.roleCondition(a.user),
    ];
  }

  private roleCondition(user: string) {
    return {
      ConditionCheck: {
        TableName: "paneldelivery_users",
        Key: { group: str(this.target.group), user_id: str(user) },
        ConditionExpression: "store_id=:store AND superadmin=:yes AND (attribute_not_exists(pos) OR pos=:no)",
        ExpressionAttributeValues: { ":store": str(this.target.store), ":yes": { BOOL: true }, ":no": { BOOL: false } },
      },
    };
  }

  async requested(a: PanelSession, generation: string) {
    const { sdk, client } = enrollmentStorage();
    const row = (
      await client.send(
        new sdk.GetItemCommand({
          TableName: this.table,
          Key: this.key("CONSENT"),
          ConsistentRead: true,
          ProjectionExpression: "Generation,AuthorityKind,StoreCode,ServerId,PanelUserId,IntegrationHash,GrantRevision,ExpiresAt,DispatchedAt",
        }),
      )
    ).Item;
    return (
      row?.Generation?.S === generation &&
      row.StoreCode?.S === this.target.store &&
      row.ServerId?.S === this.target.server &&
      (!!row.DispatchedAt?.N ||
        (row.AuthorityKind?.S === this.authorityKind &&
          row.PanelUserId?.S === a.user &&
          row.IntegrationHash?.S === a.grantHash &&
          Number(row.GrantRevision?.N) === a.revision &&
          Number(row.ExpiresAt?.N) > Date.now() / 1000))
    );
  }

  async connect(a: PanelSession, generation: string) {
    const now = Math.floor(Date.now() / 1000);
    const chain = this.authorityKind === "panel-chain-v1";
    if (
      (a.scope !== (chain ? "commission:unassigned:" : "commission:kds:") + this.target.installation &&
        !(chain && a.scope === "commission:unassigned")) ||
      !a.grantHash ||
      !Number.isSafeInteger(a.revision) ||
      a.expires <= now
    )
      return false;
    return this.commit(a, generation, chain, a);
  }

  // Called only for a server-verified Panel session. No service grant is issued
  // or borrowed, and this authority cannot be used for a print.
  async connectFromSession(user: string, generation: string, offerExpiry: number) {
    const now = Math.floor(Date.now() / 1000);
    if (
      typeof user !== "string" ||
      !user ||
      user.length > 128 ||
      !Number.isSafeInteger(offerExpiry) ||
      offerExpiry <= now + 5 ||
      this.authorityKind === "panel-store-v1"
    )
      return false;
    return this.commit({ user, expires: Math.min(now + 120, offerExpiry) }, generation, this.authorityKind === "panel-chain-v1");
  }

  private async commit(a: PanelActor, generation: string, chain: boolean, delegated?: PanelSession) {
    const { sdk, client } = enrollmentStorage();
    const now = Math.floor(Date.now() / 1000);
    const kind = delegated ? this.authorityKind : chain ? "panel-session-chain-v1" : "panel-session-kds-v1";
    try {
      await client.send(
        new sdk.TransactWriteItemsCommand({
          TransactItems: [
            ...(delegated ? this.conditions(delegated) : [this.roleCondition(a.user)]),
            ...(chain
              ? [
                  {
                    ConditionCheck: {
                      TableName: this.table,
                      Key: { PartitionKey: str("LABEL-ALLOCATION#" + this.target.installation), InstallationId: str("ACTIVE") },
                      ConditionExpression: "attribute_not_exists(PartitionKey)",
                    },
                  },
                ]
              : []),
            {
              ConditionCheck: {
                TableName: this.table,
                Key: this.key(chain ? "UNASSIGNED" : "OFFER"),
                ConditionExpression:
                  "Generation=:gen AND " +
                  (chain ? "attribute_not_exists(StoreCode)" : "StoreCode=:store") +
                  " AND ServerId=:server AND ComputerName=:host AND ExpiresAt>:now",
                ExpressionAttributeValues: {
                  ":gen": str(generation),
                  ...(!chain && { ":store": str(this.target.store) }),
                  ":server": str(this.target.server),
                  ":host": str(this.target.hostname),
                  ":now": num(now),
                },
              },
            },
            {
              Put: {
                TableName: this.table,
                Item: {
                  ...this.key("CONSENT"),
                  AuthorityKind: str(kind),
                  ...(delegated && {
                    ...(chain && { CommissionScope: str(delegated.scope) }),
                    IntegrationHash: str(delegated.grantHash),
                    GrantRevision: num(delegated.revision),
                  }),
                  Generation: str(generation),
                  PanelUserId: str(a.user),
                  StoreCode: str(this.target.store),
                  ServerId: str(this.target.server),
                  RequestedAt: num(now),
                  ExpiresAt: num(a.expires),
                },
                ConditionExpression:
                  "attribute_not_exists(PartitionKey) OR (attribute_not_exists(DispatchedAt) AND " +
                  (chain || !delegated ? "ExpiresAt<=:now" : "(Generation<>:gen OR ExpiresAt<=:now)") +
                  ")",
                ExpressionAttributeValues: { ...(delegated && !chain && { ":gen": str(generation) }), ":now": num(now) },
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
      if (!delegated) {
        // Never report a replay when a role, ownership or freshness check failed.
        if (
          cause.CancellationReasons.at(-1)?.Code !== "ConditionalCheckFailed" ||
          cause.CancellationReasons.slice(0, -1).some(r => r.Code && r.Code !== "None")
        )
          return false;
        // A race may be reported as a replay only for this exact submission.
        const { Item } = await client.send(
          new sdk.GetItemCommand({
            TableName: this.table,
            Key: this.key("CONSENT"),
            ConsistentRead: true,
            ProjectionExpression: "Generation,AuthorityKind,StoreCode,ServerId,PanelUserId,ExpiresAt,DispatchedAt",
          }),
        );
        return (
          Item?.Generation?.S === generation &&
          Item.AuthorityKind?.S === kind &&
          Item.StoreCode?.S === this.target.store &&
          Item.ServerId?.S === this.target.server &&
          Item.PanelUserId?.S === a.user &&
          (!!Item.DispatchedAt?.N || Number(Item.ExpiresAt?.N) > Date.now() / 1000)
        );
      }
      const live = await this.authorize(a.user, delegated.grantHash, false, Math.floor(Date.now() / 1000));
      return !!live && live.revision === delegated.revision && this.requested(live, generation);
    }
  }
}
