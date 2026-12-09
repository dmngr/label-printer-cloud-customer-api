import { sha256Hex } from "./bearer-authorizer";

// Only the integration owner provisions this per-store service credential.
export const panelCredentialName = "/label-ninja/integrations/dm-panel/crats/193624/credential";
interface Parameter {
  Name?: string;
  Type?: string;
  Value?: string;
}
async function readParameter(): Promise<Parameter | undefined> {
  // AWS Lambda's Node runtime supplies SDK v3, as for the other storage clients.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const sdk = require("@aws-sdk/client-ssm") as {
    SSMClient: new (options: object) => { send(command: unknown): Promise<{ Parameter?: Parameter }> };
    GetParameterCommand: new (input: { Name: string; WithDecryption: boolean }) => unknown;
  };
  return (await new sdk.SSMClient({}).send(new sdk.GetParameterCommand({ Name: panelCredentialName, WithDecryption: true }))).Parameter;
}

export async function panelGrantReference(read = readParameter): Promise<string | undefined> {
  try {
    const parameter = await read();
    if (
      parameter?.Name !== panelCredentialName ||
      parameter.Type !== "SecureString" ||
      !/^ln-system-v1\.[A-Za-z0-9_-]{32,200}$/.test(parameter.Value ?? "")
    )
      return;
    return sha256Hex(parameter.Value);
  } catch (error) {
    if ((error as { name?: string }).name === "ParameterNotFound") return;
    throw error;
  }
}
