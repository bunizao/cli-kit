import assert from "node:assert/strict";
import test from "node:test";
import {
  autoConnectPolicy,
  chooseResource,
  clearAutoConnectCache,
  CLAUDE_CLIENT_ID,
  isClaudeIssuer,
  verifyClaudeAssertion,
} from "../dist/auto-connect.js";

const ISSUER = "https://identity.anthropic.com/issuers/org-abc";
const OTHER_ISSUER = "https://identity.anthropic.com/issuers/org-abcd";
const JWKS_URI = `${ISSUER}/jwks`;
const AS = "https://mcp.example.com";
const RESOURCE = `${AS}/mcp`;
const POLICY = { issuer: ISSUER, email: "Owner.Name+uni@Example.com" };

const b64url = (input) => Buffer.from(typeof input === "string" ? input : new Uint8Array(input)).toString("base64url");

async function issuer({ discovered = ISSUER, jwksUri = JWKS_URI } = {}) {
  clearAutoConnectCache();
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const jwk = { ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: "k1", alg: "ES256", use: "sig" };
  const calls = [];
  const fetch = async (url) => {
    calls.push(String(url));
    if (url === `${ISSUER}/.well-known/openid-configuration`) return Response.json({ issuer: discovered, jwks_uri: jwksUri });
    if (url === JWKS_URI) return Response.json({ keys: [jwk] });
    return new Response("not found", { status: 404 });
  };
  const sign = async (claims = {}, header = {}, key = keys.privateKey) => {
    const now = Math.floor(Date.now() / 1000);
    const head = b64url(JSON.stringify({ alg: "ES256", typ: "oauth-id-jag+jwt", kid: "k1", ...header }));
    const body = b64url(JSON.stringify({
      iss: ISSUER,
      sub: "opaque",
      email: "owner.name+uni@example.com",
      aud: [AS],
      client_id: CLAUDE_CLIENT_ID,
      resource: RESOURCE,
      iat: now,
      exp: now + 45,
      jti: crypto.randomUUID(),
      ...claims,
    }));
    const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(`${head}.${body}`));
    return `${head}.${body}.${b64url(signature)}`;
  };
  return { fetch, sign, calls };
}

function memoryReplay() {
  const seen = new Set();
  return { claim: async (iss, jti) => (seen.has(`${iss} ${jti}`) ? false : (seen.add(`${iss} ${jti}`), true)) };
}

function verify(fixture, assertion, overrides = {}) {
  return verifyClaudeAssertion(assertion, {
    policy: POLICY,
    audience: AS,
    clientId: CLAUDE_CLIENT_ID,
    resources: [RESOURCE],
    requestedResource: RESOURCE,
    replay: memoryReplay(),
    fetch: fixture.fetch,
    ...overrides,
  });
}

test("policy accepts only an exact Claude issuer URL and an address", () => {
  assert.equal(isClaudeIssuer(ISSUER), true);
  for (const bad of [`${ISSUER}/`, `${ISSUER}?x=1`, "http://identity.anthropic.com/issuers/a", "https://identity.anthropic.com.evil.example/issuers/a", "https://identity.anthropic.com:8443/issuers/a", "https://identity.anthropic.com/other/a"]) {
    assert.equal(isClaudeIssuer(bad), false, bad);
  }
  assert.equal(autoConnectPolicy({}), null);
  assert.equal(autoConnectPolicy({ AUTO_CONNECT_ISSUER: ISSUER }), null);
  assert.equal(autoConnectPolicy({ AUTO_CONNECT_ISSUER: ISSUER, AUTO_CONNECT_EMAIL: "nope" }), null);
  assert.deepEqual(autoConnectPolicy({ AUTO_CONNECT_ISSUER: ` ${ISSUER} `, AUTO_CONNECT_EMAIL: "a@b.c" }), { issuer: ISSUER, email: "a@b.c" });
});

test("a valid assertion from the owner passes", async () => {
  const fixture = await issuer();
  const result = await verify(fixture, await fixture.sign({ scope: "read" }));
  assert.deepEqual(result, { ok: true, email: "owner.name+uni@example.com", subject: "opaque", resource: RESOURCE, scope: "read" });
});

test("it passes with neither a resource claim nor parameter", async () => {
  const fixture = await issuer();
  const result = await verify(fixture, await fixture.sign({ resource: undefined }), { requestedResource: null });
  assert.equal(result.ok, true);
  assert.equal(result.resource, null);
});

test("an unknown issuer is refused before any key is fetched", async () => {
  const fixture = await issuer();
  const result = await verify(fixture, await fixture.sign({ iss: OTHER_ISSUER }));
  assert.equal(result.ok, false);
  assert.deepEqual(fixture.calls, []);
});

test("another member of the same organization is refused with access_denied", async () => {
  const fixture = await issuer();
  const result = await verify(fixture, await fixture.sign({ email: "classmate@example.com" }));
  assert.equal(result.error, "access_denied");
  const tagless = await verify(fixture, await fixture.sign({ email: "owner.name@example.com" }));
  assert.equal(tagless.error, "access_denied");
});

test("an assertion is accepted once", async () => {
  const fixture = await issuer();
  const replay = memoryReplay();
  const assertion = await fixture.sign();
  assert.equal((await verify(fixture, assertion, { replay })).ok, true);
  const again = await verify(fixture, assertion, { replay });
  assert.equal(again.ok, false);
  assert.match(again.description, /already used/u);
});

test("bad audience, client, type, algorithm, lifetime and signature are refused", async () => {
  const fixture = await issuer();
  const now = Math.floor(Date.now() / 1000);
  const stranger = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
  const cases = {
    audience: await fixture.sign({ aud: ["https://other.example"] }),
    twoAudiences: await fixture.sign({ aud: [AS, "https://other.example"] }),
    client: await fixture.sign({ client_id: "https://evil.example/client" }),
    type: await fixture.sign({}, { typ: "JWT" }),
    none: `${b64url(JSON.stringify({ alg: "none", typ: "oauth-id-jag+jwt" }))}.${b64url(JSON.stringify({ iss: ISSUER }))}.`,
    expired: await fixture.sign({ iat: now - 600, exp: now - 300 }),
    future: await fixture.sign({ iat: now + 600, exp: now + 645 }),
    longLived: await fixture.sign({ exp: now + 3600 }),
    noJti: await fixture.sign({ jti: undefined }),
    noSub: await fixture.sign({ sub: undefined }),
    forged: await fixture.sign({}, {}, stranger.privateKey),
  };
  for (const [name, assertion] of Object.entries(cases)) {
    const result = await verify(fixture, assertion);
    assert.equal(result.ok, false, name);
    assert.equal(result.error, "invalid_grant", name);
  }
});

test("a resource this server does not publish is invalid_target", async () => {
  const fixture = await issuer();
  const claim = await verify(fixture, await fixture.sign({ resource: "https://other.example/mcp" }));
  assert.equal(claim.error, "invalid_target");
  const param = await verify(fixture, await fixture.sign(), { requestedResource: "https://other.example/mcp" });
  assert.equal(param.error, "invalid_target");
});

test("a discovery document for another issuer, or a plain-http key set, is refused", async () => {
  for (const options of [{ discovered: OTHER_ISSUER }, { jwksUri: "http://identity.anthropic.com/jwks" }]) {
    const fixture = await issuer(options);
    const result = await verify(fixture, await fixture.sign());
    assert.equal(result.ok, false);
  }
});

test("resource matching ignores a trailing slash, host case and a default port", () => {
  assert.equal(chooseResource("https://MCP.example.com:443/mcp/", undefined, [RESOURCE]), RESOURCE);
  assert.equal(chooseResource(undefined, `${RESOURCE}/`, [RESOURCE]), RESOURCE);
  assert.equal(chooseResource([RESOURCE, "https://other.example"], RESOURCE, [RESOURCE]), false);
  assert.equal(chooseResource(undefined, undefined, [RESOURCE]), null);
});
