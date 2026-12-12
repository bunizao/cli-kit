export declare const JWT_BEARER_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";
/** Claude's Client ID Metadata Document, the client_id Claude presents for this grant. */
export declare const CLAUDE_CLIENT_ID = "https://claude.ai/oauth/mcp-oauth-client-metadata";
export declare const CLAUDE_REDIRECT_URI = "https://claude.ai/api/mcp/auth_callback";
export declare const CLAUDE_ISSUER_HOST = "identity.anthropic.com";
/** An hour: Claude trades a fresh assertion when it lapses, and it bounds access after offboarding. */
export declare const AUTO_CONNECT_TOKEN_TTL_SECONDS: number;
export interface AutoConnectEnv {
    readonly AUTO_CONNECT_ISSUER?: string | undefined;
    readonly AUTO_CONNECT_EMAIL?: string | undefined;
}
export interface AutoConnectPolicy {
    readonly issuer: string;
    readonly email: string;
}
/** The trust policy, or null when auto-connect is off or either value is malformed. */
export declare function autoConnectPolicy(env: AutoConnectEnv): AutoConnectPolicy | null;
/** https://identity.anthropic.com/issuers/<id>, exactly: no port, query, fragment or trailing slash. */
export declare function isClaudeIssuer(value: string): boolean;
/** The whole address, case-insensitive; dots and plus tags count. */
export declare function sameEmail(left: string, right: string): boolean;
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
export type VerifyAssertionResult = {
    readonly ok: true;
    readonly email: string;
    readonly subject: string;
    /** The server the token is for, or null when neither claim nor request named one. */
    readonly resource: string | null;
    readonly scope: string | null;
} | {
    readonly ok: false;
    /** The OAuth error for the token response. */
    readonly error: "invalid_grant" | "invalid_target" | "access_denied";
    /** Safe to return as error_description: names the failed check, never the token. */
    readonly description: string;
};
export declare function clearAutoConnectCache(): void;
/**
 * Validates a Claude-issued ID-JAG against the owner's policy, in the order the Claude docs
 * give: issuer, keys, signature, type, audience, client, subject, time, replay, resource, then
 * the owner's email.
 */
export declare function verifyClaudeAssertion(assertion: string, options: VerifyAssertionOptions): Promise<VerifyAssertionResult>;
/**
 * The server the token is for: the request's resource, which must be one the claim names (or
 * any published one without a claim); else the claim's only value; else null. False when the
 * claim or the request names a server this one does not publish.
 */
export declare function chooseResource(claim: unknown, requested: string | null | undefined, published: readonly string[]): string | null | false;
/** Ignores a trailing slash, host letter case and a default port. */
export declare function normalizeResource(value: string): string | null;
