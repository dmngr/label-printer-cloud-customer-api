const systemsFunction = "arn:aws:lambda:eu-west-1:787324535455:function:label-printer-cloud-panel-activation";
export async function publishPanelActivation(requestId: string): Promise<"pending" | "ready" | "conflict"> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- supplied by the Lambda runtime
  const { LambdaClient, InvokeCommand } = require("@aws-sdk/client-lambda");
  const result = await new LambdaClient({ maxAttempts: 1 }).send(
    new InvokeCommand({
      FunctionName: systemsFunction,
      InvocationType: "RequestResponse",
      Payload: Buffer.from(JSON.stringify({ panelActivation: requestId })),
    }),
  );
  if (result.StatusCode !== 200 || result.FunctionError || !result.Payload) throw new Error("activation_owner_unavailable");
  const answer = JSON.parse(Buffer.from(result.Payload).toString("utf8"));
  if (!["pending", "ready", "conflict"].includes(answer?.status)) throw new Error("activation_owner_unavailable");
  return answer.status;
}
