import { isIP } from "node:net";
import { randomUUID } from "node:crypto";
import type { TechnicianDirectory, TechnicianGrant, TechnicianTarget } from "../lib/technician-enrollment";
import type { TechnicianIdentity } from "../lib/technician-identity";
import type { EnrollmentConsent, EnrollmentRepository, VerifiedInstallation } from "../lib/installation-enrollments";

type Item = Record<string, { S?: string; N?: string; BOOL?: boolean; L?: { S?: string }[] }>;
interface Output {
  Items?: Item[];
  Item?: Item;
  LastEvaluatedKey?: Item;
}
interface Sdk {
  DynamoDBClient: new (config: object) => { send(command: unknown): Promise<Output> };
  GetItemCommand: new (input: object) => unknown;
  QueryCommand: new (input: object) => unknown;
  TransactWriteItemsCommand: new (input: object) => unknown;
}
let runtime: { sdk: Sdk; client: InstanceType<Sdk["DynamoDBClient"]> } | undefined;
export function enrollmentStorage() {
  if (!runtime) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const sdk = require("@aws-sdk/client-dynamodb") as Sdk;
    runtime = { sdk, client: new sdk.DynamoDBClient({}) };
  }
  return runtime;
}
function identity(item: Item): EnrollmentConsent {
  return { installationId: item.InstallationId.S!, generation: item.Generation.S!, storeCode: item.StoreCode?.S ?? "", serverId: item.ServerId.S! };
}
export const offerProjection = "InstallationId,Generation,StoreCode,ServerId,ComputerName,ExpiresAt,SeenAt,ExternalIp,LocalIps,RestrictedStoreCode";
function verifiedOffer(row: Item): VerifiedInstallation {
  const localIps = row.LocalIps?.L?.map(a => a.S ?? "")
    .filter(ip => isIP(ip))
    .slice(0, 8);
  const externalIp = row.ExternalIp?.S;
  const seenAt = Number(row.SeenAt?.N);
  return {
    ...identity(row),
    ...(row.RestrictedStoreCode && { restrictedStoreCode: row.RestrictedStoreCode.S ?? "" }),
    hostname: row.ComputerName.S!,
    expiresAt: Number(row.ExpiresAt.N),
    ...(externalIp && isIP(externalIp) && { externalIp }),
    ...(localIps?.length && { localIps }),
    ...(Number.isSafeInteger(seenAt) && { seenAt }),
  };
}
export class InstallationEnrollments implements EnrollmentRepository, TechnicianDirectory {
  constructor(
    private readonly table: string,
    private readonly tokenTable: string,
  ) {}
  private async list(partition: string, projection: string): Promise<Item[]> {
    const { sdk, client } = enrollmentStorage();
    let cursor: Item | undefined;
    const items: Item[] = [];
    do {
      const page = await client.send(
        new sdk.QueryCommand({
          TableName: this.table,
          KeyConditionExpression: "PartitionKey = :partition",
          ExpressionAttributeValues: { ":partition": { S: partition } },
          ProjectionExpression: projection,
          ConsistentRead: true,
          ...(cursor && { ExclusiveStartKey: cursor }),
        }),
      );
      items.push(...(page.Items ?? []));
      cursor = page.LastEvaluatedKey;
    } while (cursor && Object.keys(cursor).length);
    return items;
  }
  async offers(group: string): Promise<VerifiedInstallation[]> {
    const rows = await this.list("OFFER#" + group, offerProjection);
    return rows.map(verifiedOffer);
  }
  async chainOffers(group: string): Promise<VerifiedInstallation[]> {
    return (await this.list("UNASSIGNED#" + group, offerProjection)).map(verifiedOffer);
  }
  async chainOffer(group: string, id: string) {
    const row = await this.get("UNASSIGNED#" + group, id, offerProjection);
    return row && verifiedOffer(row);
  }
  async confirmManaged(group: string, offer: VerifiedInstallation, store: string) {
    if (offer.storeCode && offer.storeCode !== store) return false;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const sdk = require("@aws-sdk/client-lambda") as {
      LambdaClient: new (options: object) => { send(command: unknown): Promise<{ FunctionError?: string; Payload?: Uint8Array }> };
      InvokeCommand: new (input: object) => unknown;
    };
    const result = await new sdk.LambdaClient({}).send(
      new sdk.InvokeCommand({
        FunctionName: "label-printer-cloud-private-installation-verifier",
        InvocationType: "RequestResponse",
        Payload: Buffer.from(
          JSON.stringify({
            operation: offer.storeCode ? "confirm-managed-store" : "confirm-managed-chain",
            group,
            store,
            installationId: offer.installationId,
            generation: offer.generation,
          }),
        ),
      }),
    );
    if (result.FunctionError || !result.Payload) throw new Error("managed_verifier_unavailable");
    return JSON.parse(Buffer.from(result.Payload).toString()).confirmed === true;
  }
  async pendingForInstallation(group: string, store: string, id: string, now: number) {
    const row = await this.get("CONSENT#" + group, id, "StoreCode,ExpiresAt,DispatchedAt");
    return row?.StoreCode?.S === store && (!!row.DispatchedAt?.N || Number(row.ExpiresAt?.N) > now);
  }
  async pendingForStore(group: string, store: string, now: number): Promise<Set<string>> {
    const rows = await this.list("CONSENT#" + group, "InstallationId,StoreCode,ExpiresAt,DispatchedAt");
    return new Set(
      rows.filter(row => row.StoreCode?.S === store && (row.DispatchedAt?.N || Number(row.ExpiresAt?.N) > now)).map(row => row.InstallationId.S!),
    );
  }
  async consents(group: string): Promise<EnrollmentConsent[]> {
    return (await this.list("CONSENT#" + group, "InstallationId,Generation,StoreCode,ServerId")).map(identity);
  }
  private async get(partition: string, id: string, projection: string) {
    const { sdk, client } = enrollmentStorage();
    return (
      await client.send(
        new sdk.GetItemCommand({
          TableName: this.table,
          ConsistentRead: true,
          ProjectionExpression: projection,
          Key: { PartitionKey: { S: partition }, InstallationId: { S: id } },
        }),
      )
    ).Item;
  }
  async grant(group: string, store: string, subject: string): Promise<TechnicianGrant | undefined> {
    const row = await this.get(
      "TECH#" + group,
      store + "/" + subject,
      "StoreCode,SubjectId,ParentMember,GrantRevision,AllowedInstallation,ServerId,CanTestPrint,GrantScope",
    );
    if (
      row?.SubjectId?.S !== subject ||
      row.StoreCode?.S !== store ||
      !/^[a-f0-9]{64}$/.test(row.ParentMember?.S ?? "") ||
      !["installation", "store"].includes(row.GrantScope?.S ?? "") ||
      !row.ServerId?.S ||
      !row.GrantRevision?.S ||
      !row.AllowedInstallation?.S
    )
      return undefined;
    return {
      group,
      store,
      subject,
      member: row.ParentMember.S!,
      revision: row.GrantRevision.S,
      installation: row.AllowedInstallation.S,
      server: row.ServerId.S,
      scope: row.GrantScope.S as TechnicianGrant["scope"],
      testPrint: row.GrantScope.S === "installation" && row.CanTestPrint?.BOOL === true,
    };
  }
  async offer(group: string, id: string) {
    const row = await this.get("OFFER#" + group, id, offerProjection);
    return row && verifiedOffer(row);
  }
  async requested(grant: TechnicianGrant, o: VerifiedInstallation) {
    const row = await this.get(
      "CONSENT#" + grant.group,
      o.installationId,
      "Generation,StoreCode,ServerId,ExpiresAt,DispatchedAt,AuthorityKind,GrantRevision,SubjectId,ParentMember",
    );
    return (
      row?.Generation?.S === o.generation &&
      (Boolean(row.DispatchedAt?.N) ||
        (row.AuthorityKind?.S === "workforce-v1" &&
          row.GrantRevision?.S === grant.revision &&
          row.SubjectId?.S === grant.subject &&
          row.ParentMember?.S === grant.member)) &&
      row.StoreCode?.S === o.storeCode &&
      row.ServerId?.S === o.serverId &&
      Number(row.ExpiresAt?.N) > Math.floor(Date.now() / 1000)
    );
  }
  private async transact(items: object[]) {
    const { sdk, client } = enrollmentStorage();
    try {
      await client.send(new sdk.TransactWriteItemsCommand({ TransactItems: items }));
      return true;
    } catch (error) {
      const cause = error as { name: string; CancellationReasons?: { Code?: string }[] };
      if (
        cause.name === "TransactionCanceledException" &&
        cause.CancellationReasons?.some(r => r.Code === "ConditionalCheckFailed") &&
        cause.CancellationReasons.every(r => !r.Code || ["None", "ConditionalCheckFailed"].includes(r.Code))
      )
        return false;
      throw error;
    }
  }
  private membership(group: string, member: string) {
    return {
      TableName: this.tokenTable,
      Key: { TokenHash: { S: member } },
      ConditionExpression: "contains(StoreIds, :group)",
      ExpressionAttributeValues: { ":group": { S: group } },
    };
  }
  private grantCondition(g: TechnicianGrant) {
    return {
      TableName: this.table,
      Key: { PartitionKey: { S: "TECH#" + g.group }, InstallationId: { S: g.store + "/" + g.subject } },
      ConditionExpression:
        "GrantScope = :scope AND GrantRevision = :r AND ParentMember = :m AND AllowedInstallation = :i AND SubjectId = :s AND StoreCode = :store AND ServerId = :server",
      ExpressionAttributeValues: {
        ":scope": { S: g.scope },
        ":r": { S: g.revision },
        ":m": { S: g.member },
        ":i": { S: g.installation },
        ":s": { S: g.subject },
        ":store": { S: g.store },
        ":server": { S: g.server },
      },
    };
  }
  async link(
    t: TechnicianTarget,
    o: VerifiedInstallation,
    tech: TechnicianIdentity,
    member: string,
    grantedBy: string,
    allowTest: boolean,
    scope: TechnicianGrant["scope"],
  ) {
    const now = Math.floor(Date.now() / 1000);
    if (tech.expires <= now) return false;
    return this.transact([
      { ConditionCheck: this.membership(t.group, member) },
      {
        ConditionCheck: {
          TableName: this.table,
          Key: { PartitionKey: { S: "OFFER#" + t.group }, InstallationId: { S: o.installationId } },
          ConditionExpression: "Generation = :g AND StoreCode = :s AND ServerId = :t AND ComputerName = :h AND ExpiresAt > :now",
          ExpressionAttributeValues: {
            ":g": { S: o.generation },
            ":s": { S: o.storeCode },
            ":t": { S: o.serverId },
            ":h": { S: o.hostname },
            ":now": { N: String(now) },
          },
        },
      },
      {
        Put: {
          TableName: this.table,
          Item: {
            PartitionKey: { S: "TECH#" + t.group },
            InstallationId: { S: t.store + "/" + tech.id },
            SubjectId: { S: tech.id },
            GrantedBy: { S: grantedBy },
            GrantScope: { S: scope },
            CanTestPrint: { BOOL: allowTest },
            ServerId: { S: o.serverId },
            StoreCode: { S: o.storeCode },
            AllowedInstallation: { S: o.installationId },
            ParentMember: { S: member },
            GrantRevision: { S: randomUUID() },
            CreatedAt: { N: String(now) },
          },
          ConditionExpression: "attribute_not_exists(PartitionKey) OR attribute_exists(RevokedAt)",
        },
      },
    ]);
  }
  printConditions(g: TechnicianGrant) {
    const condition = this.grantCondition(g);
    return [
      { ConditionCheck: this.membership(g.group, g.member) },
      {
        ConditionCheck: {
          ...condition,
          ConditionExpression: condition.ConditionExpression + " AND CanTestPrint = :yes",
          ExpressionAttributeValues: { ...condition.ExpressionAttributeValues, ":yes": { BOOL: true } },
        },
      },
    ];
  }
  revoke(g: TechnicianGrant, by: string, managerMember?: string) {
    const { Key, ...condition } = this.grantCondition(g);
    return this.transact([
      ...(managerMember ? [{ ConditionCheck: this.membership(g.group, managerMember) }] : []),
      {
        Put: {
          ...condition,
          Item: { ...Key, RevokedAt: { N: String(Math.floor(Date.now() / 1000)) }, RevokedBy: { S: by }, PriorRevision: { S: g.revision } },
        },
      },
    ]);
  }
  connect(g: TechnicianGrant, o: VerifiedInstallation, expires: number) {
    return this.request(g.group, o, g.member, Math.floor(Date.now() / 1000), { grant: g, expires });
  }
  async request(
    group: string,
    target: EnrollmentConsent,
    actor: string,
    now: number,
    technician?: { grant: TechnicianGrant; expires: number },
  ): Promise<boolean> {
    const { sdk, client } = enrollmentStorage();
    const start = Date.now();
    const membership = this.membership(group, actor);
    const id = { S: target.installationId };
    const generation = { S: target.generation },
      store = { S: target.storeCode },
      server = { S: target.serverId };
    // Two separate key spaces. The customer role can condition-check an offer and can only write the consent.
    // Repeated clicks for the same offer preserve the original actor and time.
    const expected = { ":generation": generation, ":store": store, ":server": server };
    const verify = {
      TableName: this.table,
      Key: { PartitionKey: { S: "OFFER#" + group }, InstallationId: id },
      ConditionExpression: "Generation = :generation AND StoreCode = :store AND ServerId = :server AND ExpiresAt > :now",
      ExpressionAttributeValues: { ...expected, ":now": { N: String(now) } },
    };
    const consentKey = { PartitionKey: { S: "CONSENT#" + group }, InstallationId: id };
    const tx = async (replay: boolean) => {
      if (technician && technician.expires <= Math.floor(Date.now() / 1000)) return false;
      const consent = replay
        ? {
            ConditionCheck: {
              TableName: this.table,
              Key: consentKey,
              ConditionExpression:
                "Generation = :generation AND StoreCode = :store AND ServerId = :server" +
                (technician ? " AND SubjectId = :subject AND GrantRevision = :r AND ParentMember = :m AND ExpiresAt > :t" : ""),
              ExpressionAttributeValues: {
                ...expected,
                ...(technician && {
                  ":subject": { S: technician.grant.subject },
                  ":r": { S: technician.grant.revision },
                  ":m": { S: actor },
                  ":t": { N: String(Math.floor(Date.now() / 1000)) },
                }),
              },
            },
          }
        : {
            Put: {
              TableName: this.table,
              Item: {
                ...consentKey,
                Generation: generation,
                StoreCode: store,
                ServerId: server,
                RequestedBy: { S: (technician?.grant.subject ?? actor).slice(0, 16) },
                ...(technician
                  ? {
                      ParentMember: { S: actor },
                      SubjectId: { S: technician.grant.subject },
                      GrantRevision: { S: technician.grant.revision },
                      GrantScope: { S: technician.grant.scope },
                      AuthorityKind: { S: "workforce-v1" },
                    }
                  : { MembershipHash: { S: actor } }),
                RequestedAt: { N: String(now) },
                ExpiresAt: { N: String(Math.min(now + 86400, technician?.expires ?? Infinity)) },
              },
              ConditionExpression: "attribute_not_exists(PartitionKey) OR Generation <> :generation",
              ExpressionAttributeValues: { ":generation": generation },
            },
          };
      try {
        await client.send(
          new sdk.TransactWriteItemsCommand({
            TransactItems: [
              { ConditionCheck: membership },
              ...(technician ? [{ ConditionCheck: this.grantCondition(technician.grant) }] : []),
              { ConditionCheck: verify },
              consent,
            ],
          }),
        );
        return true;
      } catch (error) {
        const e = error as { name?: string; CancellationReasons?: { Code?: string }[] };
        if (
          e.name === "TransactionCanceledException" &&
          e.CancellationReasons?.some(reason => reason.Code === "ConditionalCheckFailed") &&
          e.CancellationReasons.every(reason => !reason.Code || reason.Code === "None" || reason.Code === "ConditionalCheckFailed")
        )
          return false;
        throw error;
      }
    };
    for (let attempt = 0; ; attempt++) {
      verify.ExpressionAttributeValues[":now"].N = String(now + Math.floor((Date.now() - start) / 1000));
      try {
        return (await tx(false)) || (await tx(true));
      } catch (error) {
        const cause = error as { name?: string; CancellationReasons?: { Code?: string }[] };
        const conflict =
          cause.name === "TransactionConflictException" ||
          (cause.name === "TransactionCanceledException" &&
            cause.CancellationReasons?.some(reason => reason.Code === "TransactionConflict") &&
            cause.CancellationReasons.every(reason => !reason.Code || ["TransactionConflict", "None"].includes(reason.Code)));
        if (!conflict || attempt === 3) throw error;
        await new Promise(resolve => setTimeout(resolve, (20 + Math.random() * 20) * 2 ** attempt));
      }
    }
  }
}
