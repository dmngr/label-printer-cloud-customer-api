import type { EnrollmentConsent, EnrollmentRepository, VerifiedInstallation } from "../lib/installation-enrollments";

type Item = Record<string, { S?: string; N?: string }>;
interface Output {
  Items?: Item[];
  Item?: Item;
  LastEvaluatedKey?: Item;
}
interface Sdk {
  DynamoDBClient: new (config: object) => { send(command: unknown): Promise<Output> };
  QueryCommand: new (input: object) => unknown;
  TransactWriteItemsCommand: new (input: object) => unknown;
}
let runtime: { sdk: Sdk; client: InstanceType<Sdk["DynamoDBClient"]> } | undefined;
function storage() {
  if (!runtime) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const sdk = require("@aws-sdk/client-dynamodb") as Sdk;
    runtime = { sdk, client: new sdk.DynamoDBClient({}) };
  }
  return runtime;
}
function identity(item: Item): EnrollmentConsent {
  return { installationId: item.InstallationId.S!, generation: item.Generation.S!, storeCode: item.StoreCode.S!, serverId: item.ServerId.S! };
}
export class InstallationEnrollments implements EnrollmentRepository {
  constructor(
    private readonly table: string,
    private readonly tokenTable: string,
  ) {}
  private async list(partition: string, projection: string): Promise<Item[]> {
    const { sdk, client } = storage();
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
    const rows = await this.list("OFFER#" + group, "InstallationId,Generation,StoreCode,ServerId,ComputerName,ExpiresAt");
    return rows.map(row => ({ ...identity(row), hostname: row.ComputerName.S!, expiresAt: Number(row.ExpiresAt.N) }));
  }
  async consents(group: string): Promise<EnrollmentConsent[]> {
    return (await this.list("CONSENT#" + group, "InstallationId,Generation,StoreCode,ServerId")).map(identity);
  }
  async request(group: string, target: EnrollmentConsent, actor: string, now: number): Promise<boolean> {
    const { sdk, client } = storage();
    const start = Date.now();
    const membership = {
      TableName: this.tokenTable,
      Key: { TokenHash: { S: actor } },
      ConditionExpression: "contains(StoreIds, :group)",
      ExpressionAttributeValues: { ":group": { S: group } },
    };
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
      const consent = replay
        ? {
            ConditionCheck: {
              TableName: this.table,
              Key: consentKey,
              ConditionExpression: "Generation = :generation AND StoreCode = :store AND ServerId = :server",
              ExpressionAttributeValues: expected,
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
                RequestedBy: { S: actor.slice(0, 16) },
                MembershipHash: { S: actor },
                RequestedAt: { N: String(now) },
                ExpiresAt: { N: String(now + 86400) },
              },
              ConditionExpression: "attribute_not_exists(PartitionKey) OR Generation <> :generation",
              ExpressionAttributeValues: { ":generation": generation },
            },
          };
      try {
        await client.send(
          new sdk.TransactWriteItemsCommand({ TransactItems: [{ ConditionCheck: membership }, { ConditionCheck: verify }, consent] }),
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
