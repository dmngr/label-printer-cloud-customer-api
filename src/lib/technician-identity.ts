import { createHash } from "node:crypto";
import type { JWTVerifyGetKey } from "jose";
// The build copies this native JavaScript boundary verbatim. TypeScript CommonJS would rewrite its import().
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { loadJose } = require("./load-jose.js") as { loadJose(): Promise<typeof import("jose")> };

export interface TechnicianIdentity {
  id: string;
  expires: number;
}
export interface WorkforceApp {
  issuer: string;
  audience: string;
  application: string;
}
export function workforceApp(env = process.env, management = false): WorkforceApp | undefined {
  const issuer = env.LABEL_TECHNICIAN_ACCESS_ISSUER ?? "";
  const audience = (management ? env.LABEL_TECHNICIAN_ADMIN_AUD : env.LABEL_TECHNICIAN_ACCESS_AUD) ?? "";
  const application = (management ? env.LABEL_TECHNICIAN_ADMIN_APP : env.LABEL_TECHNICIAN_ACCESS_APP) ?? "";
  if (management && !workforceApp(env)) return undefined;
  if (management && (audience === env.LABEL_TECHNICIAN_ACCESS_AUD || application === env.LABEL_TECHNICIAN_ACCESS_APP)) return undefined;
  if (
    !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer) ||
    !/^[a-f0-9]{64}$/.test(audience) ||
    !/^https:\/\/[a-z0-9-]+\.label\.ninja$/.test(application)
  )
    return undefined;
  return { issuer, audience, application };
}
let certs: { issuer: string; resolve: JWTVerifyGetKey } | undefined;
export async function verifyTechnician(token: string, app: WorkforceApp, resolver?: JWTVerifyGetKey, requiredBrowserGroup?: string): Promise<TechnicianIdentity | undefined> {
  if (!token || token.length > 16384) return undefined;
  const { createRemoteJWKSet, jwtVerify } = await loadJose();
  if (!resolver && certs?.issuer !== app.issuer) {
    certs = { issuer: app.issuer, resolve: createRemoteJWKSet(new URL("/cdn-cgi/access/certs", app.issuer), { timeoutDuration: 4000 }) };
  }
  try {
    const { payload } = await jwtVerify(token, resolver ?? certs!.resolve, {
      issuer: app.issuer,
      audience: app.audience,
      algorithms: ["RS256"],
      requiredClaims: ["sub", "exp", "iat", "email"],
    });
    const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (
      audiences.length !== 1 ||
      audiences[0] !== app.audience ||
      payload.type !== "app" ||
      typeof payload.sub !== "string" ||
      !payload.sub ||
      payload.sub.length > 255 ||
      typeof payload.email !== "string" ||
      !payload.email ||
      payload.common_name !== undefined ||
      !Number.isSafeInteger(payload.exp) ||
      !Number.isSafeInteger(payload.iat) ||
      payload.iat! > Date.now() / 1000
    )
      return undefined;
    if (requiredBrowserGroup) {
      const fields = payload.oidc_fields;
      if (!fields || typeof fields !== "object" || Array.isArray(fields) || !("label_ninja_browser_approval_groups" in fields)) return undefined;
      const groups = fields.label_ninja_browser_approval_groups;
      if (!Array.isArray(groups) || !groups.every(g => typeof g === "string") || !groups.includes(requiredBrowserGroup)) return undefined;
    }
    return {
      id: createHash("sha256")
        .update(JSON.stringify([app.issuer, app.audience, payload.sub]))
        .digest("hex"),
      expires: payload.exp!,
    };
  } catch {
    return undefined;
  }
}
