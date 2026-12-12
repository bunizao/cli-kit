// Claude auto-connect (Enterprise Managed Auth) for a one-owner MCP server: a Claude Team or
// Enterprise organization connects its member to the server with no sign-in. Claude signs an
// identity assertion (an ID-JAG, typ `oauth-id-jag+jwt`) under the organization's issuer URL and
// presents it at the token endpoint with the JWT bearer grant; the server checks it and returns
// an access token. Runtime-neutral: it needs only fetch and WebCrypto.
//
// The trust policy is two values the owner sets on the server:
// - AUTO_CONNECT_ISSUER: the Issuer URL that Claude's Auto-connect setup shows,
//   https://identity.anthropic.com/issuers/<id>, matched in full (issuers differ only by path);
// - AUTO_CONNECT_EMAIL: the address of the owner's Claude account. Every member of that
//   organization can get an assertion, so the email is what limits it to the owner.
//
// https://claude.com/docs/connectors/building/enterprise-managed-auth

import { createLocalJWKSet, decodeJwt, errors, jwtVerify, type JSONWebKeySet, type JWTPayload } from "jose";

export const JWT_BEARER_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";
/** Claude's Client ID Metadata Document, the client_id Claude presents for this grant. */
export const CLAUDE_CLIENT_ID = "https://claude.ai/oauth/mcp-oauth-client-metadata";
export const CLAUDE_REDIRECT_URI = "https://claude.ai/api/mcp/auth_callback";
export const CLAUDE_ISSUER_HOST = "identity.anthropic.com";
/** An hour: Claude trades a fresh assertion when it lapses, and it bounds access after offboarding. */
export const AUTO_CONNECT_TOKEN_TTL_SECONDS = 60 * 60;

const ID_JAG_TYPE = "oauth-id-jag+jwt";
const ALGORITHMS = ["ES256", "RS256"];
const CLOCK_SKEW_SECONDS = 60;
const MAX_LIFETIME_SECONDS = 300;
const KEY_CACHE_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5_000;

export interface AutoConnectEnv {
  readonly AUTO_CONNECT_ISSUER?: string | undefined;
  readonly AUTO_CONNECT_EMAIL?: string | undefined;
}

export interface AutoConnectPolicy {
  readonly issuer: string;
  readonly email: string;
}

/** The trust policy, or null when auto-connect is off or either value is malformed. */
export function autoConnectPolicy(env: AutoConnectEnv): AutoConnectPolicy | null {
  const issuer = env.AUTO_CONNECT_ISSUER?.trim() ?? "";
  const email = env.AUTO_CONNECT_EMAIL?.trim() ?? "";
  if (!isClaudeIssuer(issuer) || !/^[^\s@]+@[^\s@]+$/u.test(email)) return null;
  return { issuer, email };
}

/** https://identity.anthropic.com/issuers/<id>, exactly: no port, query, fragment or trailing slash. */
export function isClaudeIssuer(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.host === CLAUDE_ISSUER_HOST &&
    /^\/issuers\/[A-Za-z0-9_-]+$/u.test(url.pathname) &&
    !url.search &&
    !url.hash &&
    url.href === value
  );
}

/** The whole address, case-insensitive; dots and plus tags count. */
export function sameEmail(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

/** Each assertion is accepted once. Return true the first time a jti is seen, false after. */
export interface ReplayGuard {
  claim(issuer: string, jti: string, expiresAtMs: number): Promise<boolean>;
}

export interface VerifyAssertionOptions {
  readonly policy: AutoConnectPolicy;
  /** The authorization server's `issuer`, exactly as its metadata publishes it. */
  readonly audience: string;
  /** The token request's client_id. */
  readonly clientId: string;
  /** Every `resource` this server's protected resource metadata publishes. */
  readonly resources: readonly string[];
  /** The token request's `resource` parameter (RFC 8707), if any. */
  readonly requestedResource?: string | null | undefined;
  readonly replay: ReplayGuard;
  readonly now?: number | undefined;
  readonly fetch?: typeof fetch | undefined;
}

export type VerifyAssertionResult =
  | {
      readonly ok: true;
      readonly email: string;
      readonly subject: string;
      /** The server the token is for, or null when neither claim nor request named one. */
      readonly resource: string | null;
      readonly scope: string | null;
    }
  | {
      readonly ok: false;
      /** The OAuth error for the token response. */
      readonly error: "invalid_grant" | "invalid_target" | "access_denied";
      /** Safe to return as error_description: names the failed check, never the token. */
      readonly description: string;
    };

const keyCache = new Map<string, { keys: JSONWebKeySet; until: number }>();

export function clearAutoConnectCache(): void {
  keyCache.clear();
}

/**
 * Validates a Claude-issued ID-JAG against the owner's policy, in the order the Claude docs
 * give: issuer, keys, signature, type, audience, client, subject, time, replay, resource, then
 * the owner's email.
 */
export async function verifyClaudeAssertion(assertion: string, options: VerifyAssertionOptions): Promise<VerifyAssertionResult> {
  const now = options.now ?? Date.now();
  const nowSeconds = Math.floor(now / 1000);
  const fetcher = options.fetch ?? fetch;
  const fail = (description: string, error: "invalid_grant" | "invalid_target" | "access_denied" = "invalid_grant") =>
    ({ ok: false, error, description }) as const;

  let unverified: JWTPayload;
  try {
    unverified = decodeJwt(assertion);
  } catch {
    return fail("The assertion is not a JWT.");
  }
  // Issuer first, before any key is fetched for it.
  if (unverified.iss !== options.policy.issuer) return fail("The assertion's issuer is not trusted here.");

  let payload: JWTPayload;
  try {
    payload = await verifyWithIssuerKeys(assertion, options.policy.issuer, fetcher, now);
  } catch (error) {
    if (error instanceof KeyDiscoveryError) return fail(error.message);
    if (error instanceof errors.JWTClaimValidationFailed && error.claim === "typ") return fail("The assertion is not an ID-JAG.");
    return fail("The assertion's signature, type or lifetime is not valid.");
  }

  const audience = payload.aud;
  const audiences = typeof audience === "string" ? [audience] : Array.isArray(audience) ? audience : [];
  if (audiences.length !== 1 || audiences[0] !== options.audience) return fail("The assertion is for another authorization server.");
  if (payload["client_id"] !== options.clientId) return fail("The assertion was issued to another client.");
  if (typeof payload.sub !== "string" || !payload.sub) return fail("The assertion has no subject.");
  if (typeof payload.exp !== "number" || typeof payload.iat !== "number") return fail("The assertion has no lifetime.");
  if (payload.iat > nowSeconds + CLOCK_SKEW_SECONDS) return fail("The assertion was issued in the future.");
  if (payload.exp - payload.iat > MAX_LIFETIME_SECONDS) return fail("The assertion lives too long.");
  if (typeof payload.jti !== "string" || !payload.jti) return fail("The assertion has no jti.");
  if (!(await options.replay.claim(options.policy.issuer, payload.jti, (payload.exp + CLOCK_SKEW_SECONDS) * 1000))) {
    return fail("The assertion was already used.");
  }

  const resource = chooseResource(payload["resource"], options.requestedResource, options.resources);
  if (resource === false) return fail("The assertion or request names a resource this server does not publish.", "invalid_target");

  const email = payload["email"];
  if (typeof email !== "string" || !sameEmail(email, options.policy.email)) {
    return fail("This Claude account is not this server's owner.", "access_denied");
  }
  const scope = typeof payload["scope"] === "string" ? payload["scope"] : null;
  return { ok: true, email, subject: payload.sub, resource, scope };
}

class KeyDiscoveryError extends Error {}

async function verifyWithIssuerKeys(assertion: string, issuer: string, fetcher: typeof fetch, now: number): Promise<JWTPayload> {
  const verify = async (keys: JSONWebKeySet) =>
    (
      await jwtVerify(assertion, createLocalJWKSet(keys), {
        algorithms: ALGORITHMS,
        issuer,
        typ: ID_JAG_TYPE,
        clockTolerance: CLOCK_SKEW_SECONDS,
        currentDate: new Date(now),
        requiredClaims: ["exp", "iat", "jti", "sub"],
      })
    ).payload;
  const cached = keyCache.get(issuer);
  if (cached && cached.until > now) {
    try {
      return await verify(cached.keys);
    } catch (error) {
      // A rotated key: fetch the set again once.
      if (!(error instanceof errors.JWKSNoMatchingKey)) throw error;
    }
  }
  const keys = await discoverKeys(issuer, fetcher);
  keyCache.set(issuer, { keys, until: now + KEY_CACHE_MS });
  return verify(keys);
}

/**
 * The issuer's keys, through `<iss>/.well-known/openid-configuration`. A Claude issuer's document
 * is not a full OpenID configuration, so only `issuer` and `jwks_uri` are read. Never from the
 * assertion's header: a key or key URL there is chosen by whoever made the token.
 */
async function discoverKeys(issuer: string, fetcher: typeof fetch): Promise<JSONWebKeySet> {
  const document = (await getJson(`${issuer}/.well-known/openid-configuration`, fetcher)) as { issuer?: unknown; jwks_uri?: unknown };
  if (document.issuer !== issuer) throw new KeyDiscoveryError("The issuer's discovery document names another issuer.");
  let jwksUri: URL;
  try {
    jwksUri = new URL(String(document.jwks_uri));
  } catch {
    throw new KeyDiscoveryError("The issuer's discovery document has no jwks_uri.");
  }
  if (jwksUri.protocol !== "https:") throw new KeyDiscoveryError("The issuer's jwks_uri is not https.");
  const keys = (await getJson(jwksUri.href, fetcher)) as JSONWebKeySet;
  if (!keys || !Array.isArray(keys.keys)) throw new KeyDiscoveryError("The issuer's key set is malformed.");
  return keys;
}

async function getJson(url: string, fetcher: typeof fetch): Promise<unknown> {
  let response: Response;
  try {
    response = await fetcher(url, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch {
    throw new KeyDiscoveryError("The issuer's keys could not be fetched.");
  }
  if (!response.ok) throw new KeyDiscoveryError(`The issuer's keys could not be fetched (HTTP ${response.status}).`);
  try {
    return await response.json();
  } catch {
    throw new KeyDiscoveryError("The issuer's discovery response is not JSON.");
  }
}

/**
 * The server the token is for: the request's resource, which must be one the claim names (or
 * any published one without a claim); else the claim's only value; else null. False when the
 * claim or the request names a server this one does not publish.
 */
export function chooseResource(claim: unknown, requested: string | null | undefined, published: readonly string[]): string | null | false {
  const ours = new Set(published.map(normalizeResource).filter((value): value is string => value !== null));
  const claimed = claim === undefined ? [] : Array.isArray(claim) ? claim : [claim];
  const named: string[] = [];
  for (const value of claimed) {
    const normalized = typeof value === "string" ? normalizeResource(value) : null;
    if (normalized === null || !ours.has(normalized)) return false;
    named.push(normalized);
  }
  if (requested) {
    const normalized = normalizeResource(requested);
    if (normalized === null) return false;
    const allowed = named.length ? named : [...ours];
    return allowed.includes(normalized) ? normalized : false;
  }
  return named.length === 1 ? named[0]! : named.length === 0 ? null : false;
}

/** Ignores a trailing slash, host letter case and a default port. */
export function normalizeResource(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const path = url.pathname.replace(/\/+$/u, "");
  return `${url.protocol}//${url.host}${path}${url.search}`;
}
