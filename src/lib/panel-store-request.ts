import type { APIGatewayProxyEvent } from "aws-lambda";
import { pilot } from "./panel-office";
import { gateway } from "../storage/panel-store";

const origin = "https://panel.deliverymanager.gr";
const panel = "paneldelivery.deliverymanager.gr";
export const panelReply = (statusCode: number, body: object) => ({
  statusCode,
  headers: { "Access-Control-Allow-Origin": origin, "Cache-Control": "no-store", "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

async function sessionOwner(authorization: string, group: string, store: string): Promise<unknown> {
  const result = await fetch("https://" + panel + "/label-ninja-office", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(3500),
    headers: { Authorization: authorization, "Content-Type": "application/json" },
    body: JSON.stringify({ action: "read-panel-session" }),
  });
  if (result.status === 401 || result.status === 403) return null;
  if (!result.ok) throw new Error("panel_session_service_unavailable");
  const body = (await result.json()) as { group?: string; store?: string; user?: string };
  return body.group === group && body.store === store ? body.user : null;
}

export async function panelStoreRequest(event: APIGatewayProxyEvent, verify = sessionOwner) {
  const ctx = event.requestContext;
  const auth = ctx?.authorizer;
  if (
    event.httpMethod !== "POST" ||
    event.resource !== "/kds" ||
    ctx?.apiId !== gateway ||
    ctx.stage !== "prod" ||
    ctx.domainName !== panel ||
    typeof auth?.group !== "string" ||
    !/^[a-zA-Z0-9_-]{1,64}$/.test(auth.group) ||
    !/^[0-9]{1,20}$/.test(String(auth.store_id)) ||
    typeof auth.user_id !== "string" ||
    !auth.user_id ||
    auth.user_id.length > 128 ||
    auth.principalId !== auth.user_id
  )
    return { error: panelReply(403, { error: "panel_access_required" }) };
  if (event.isBase64Encoded || event.queryStringParameters || !event.body || Buffer.byteLength(event.body) > 512)
    return { error: panelReply(400, { error: "invalid_request" }) };
  let input;
  try {
    input = JSON.parse(event.body);
  } catch {
    return { error: panelReply(400, { error: "invalid_request" }) };
  }
  const needsGeneration = input?.action === "connect" || input?.action === "activate";
  const group = auth.group as string,
    store = String(auth.store_id);
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
  const inventory = ["orphan-list", "orphan-pair", "orphan-status"].includes(input?.action);
  if (inventory) {
    const required =
      input.action === "orphan-list" ? "action" : input.action === "orphan-status" ? "action,installationId" : "action,generation,installationId";
    if (
      Object.keys(input).sort().join() !== required ||
      (input.action !== "orphan-list" && (typeof input.installationId !== "string" || !uuid.test(input.installationId))) ||
      (input.action === "orphan-pair" && (typeof input.generation !== "string" || !uuid.test(input.generation)))
    )
      return { error: panelReply(400, { error: "invalid_request" }) };
  } else if (
    group !== pilot.group ||
    store !== pilot.store ||
    !input ||
    input.server !== pilot.server ||
    !["preview", "activate", "connect", "test-status", "test-print"].includes(input.action) ||
    Object.keys(input).sort().join() !== (needsGeneration ? "action,generation,server" : "action,server") ||
    (needsGeneration && (typeof input.generation !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(input.generation)))
  )
    return { error: panelReply(400, { error: "invalid_request" }) };
  const credentials = Object.entries(event.headers ?? {}).filter(([k]) => k.toLowerCase() === "authorization");
  if (
    credentials.length !== 1 ||
    !credentials[0][1] ||
    credentials[0][1].length > 8192 ||
    (await verify(credentials[0][1], group, store)) !== auth.user_id
  )
    return { error: panelReply(403, { error: "panel_session_required" }) };
  return {
    user: auth.user_id as string,
    group,
    store,
    installationId: input.installationId as string | undefined,
    action: input.action as string,
    generation: input.generation as string | undefined,
  };
}
