/**
 * SAML 2.0 service provider: configuration, metadata, AuthnRequest redirect,
 * ACS validation and account/session mapping.
 *
 * The IdP is simulated in-process: a throwaway self-signed certificate is
 * generated at runtime and Responses/Assertions are built in canonical XML and
 * signed with node:crypto, so the real parser, canonicalizer, XMLDSig verifier,
 * condition checks and replay ledger run on every case.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { inflateRawSync } from "node:zlib";
import { X509Certificate } from "node:crypto";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  SamlProvider,
  loadSamlConfig,
  parseIdpMetadata,
  samlEnabled,
  type SamlConfig,
} from "../src/auth/saml-config.ts";
import {
  buildAuthnRequestXml,
  buildSpMetadataXml,
  validateSamlResponse,
} from "../src/auth/saml.ts";
import { XMLDSIG_NS, canonicalize, parseXml, verifyXmlSignature } from "../src/auth/saml-xml.ts";
import { api, cookieValue, startTestServer, type TestServer } from "./support.ts";
import { registerUser, type AuthSession } from "./auth-helpers.ts";
import {
  buildSamlResponse,
  makeIdpMetadataXml,
  makeTestKey,
  type SamlResponseOptions,
  type TestKey,
} from "./saml-helpers.ts";

const IDP_ENTITY_ID = "https://idp.example.test/metadata";
const IDP_SSO_URL = "https://idp.example.test/sso";
const SP_ENTITY_ID = "https://console.example.test/api/auth/saml/metadata";
const ACS_URL = "https://console.example.test/api/auth/saml/acs";

function configuredSaml(key: TestKey, overrides: Partial<SamlConfig> = {}): SamlConfig {
  const base = loadSamlConfig({
    SAML_ENTITY_ID: SP_ENTITY_ID,
    SAML_ACS_URL: ACS_URL,
    SAML_IDP_METADATA_XML: makeIdpMetadataXml({
      entityId: IDP_ENTITY_ID,
      ssoUrl: IDP_SSO_URL,
      certificateBase64: key.certificateBase64,
    }),
    SAML_ROLE_MAP: JSON.stringify({ "dirgha-approvers": "approver", "dirgha-admins": "admin" }),
  } as NodeJS.ProcessEnv);
  return { ...base, ...overrides };
}

function unconfiguredSaml(): SamlConfig {
  return loadSamlConfig({} as NodeJS.ProcessEnv);
}

interface Flow {
  relayState: string;
  cookie: string;
  requestId: string;
  location: string;
  authnRequestXml: string;
}

async function startFlow(server: TestServer): Promise<Flow> {
  const response = await fetch(`${server.baseUrl}/api/auth/saml`, { redirect: "manual" });
  const location = response.headers.get("location");
  assert.equal(response.status, 303, `start returned ${response.status}`);
  assert.ok(location, "start redirects to the IdP");
  const url = new URL(location);
  const samlRequest = url.searchParams.get("SAMLRequest");
  const relayState = url.searchParams.get("RelayState");
  assert.ok(samlRequest, "redirect carries SAMLRequest");
  assert.ok(relayState, "redirect carries RelayState");
  const authnRequestXml = inflateRawSync(Buffer.from(samlRequest, "base64")).toString("utf8");
  const parsed = parseXml(authnRequestXml);
  const requestId = parsed.attributes.find((attribute) => attribute.localName === "ID")?.value;
  assert.ok(requestId, "AuthnRequest carries an ID");
  const cookie = cookieValue(response.headers.getSetCookie?.() ?? [], "dirgha_oauth");
  assert.equal(cookie, relayState, "the state cookie carries the RelayState");
  return { relayState, cookie: cookie as string, requestId, location, authnRequestXml };
}

interface AcsResult {
  status: number;
  location: string | null;
  setCookie: string[];
  body: unknown;
}

async function postAcs(
  server: TestServer,
  xml: string,
  relayState: string,
  cookie?: string,
): Promise<AcsResult> {
  const form = new URLSearchParams({
    SAMLResponse: Buffer.from(xml, "utf8").toString("base64"),
    RelayState: relayState,
  });
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (cookie !== undefined) headers.cookie = `dirgha_oauth=${cookie}`;
  const response = await fetch(`${server.baseUrl}/api/auth/saml/acs`, {
    method: "POST",
    headers,
    body: form.toString(),
    redirect: "manual",
  });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = text.length > 0 ? JSON.parse(text) : undefined;
  } catch {
    body = text;
  }
  return {
    status: response.status,
    location: response.headers.get("location"),
    setCookie: response.headers.getSetCookie?.() ?? [],
    body,
  };
}

function errorCode(body: unknown): string | undefined {
  const record = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const error = record.error;
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as Record<string, unknown>).code;
  return typeof code === "string" ? code : undefined;
}

function errorMessage(body: unknown): string {
  const record = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const error = record.error;
  if (typeof error !== "object" || error === null) return "";
  const message = (error as Record<string, unknown>).message;
  return typeof message === "string" ? message : "";
}

function errorReason(body: unknown): string | undefined {
  const record = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const error = record.error;
  if (typeof error !== "object" || error === null) return undefined;
  const details = (error as Record<string, unknown>).details;
  if (typeof details !== "object" || details === null) return undefined;
  const reason = (details as Record<string, unknown>).reason;
  return typeof reason === "string" ? reason : undefined;
}

async function signIn(
  server: TestServer,
  key: TestKey,
  options: Partial<SamlResponseOptions> = {},
): Promise<{ flow: Flow; xml: string; finished: AcsResult }> {
  const flow = await startFlow(server);
  const xml = buildSamlResponse({
    idpEntityId: IDP_ENTITY_ID,
    spEntityId: SP_ENTITY_ID,
    acsUrl: ACS_URL,
    requestId: flow.requestId,
    key,
    ...options,
  });
  const finished = await postAcs(server, xml, flow.relayState, flow.cookie);
  return { flow, xml, finished };
}

async function createWorkspaceFor(
  server: TestServer,
  owner: AuthSession,
  name: string,
  slug: string,
): Promise<string> {
  const created = await api<{ workspace: { id: string } }>(server.baseUrl, "POST", "/api/v1/workspaces", {
    body: { name },
    cookie: owner.cookie,
    csrf: owner.csrfToken,
  });
  assert.equal(created.status, 201, `create workspace returned ${created.status}: ${JSON.stringify(created.body)}`);
  const id = created.body.workspace.id;
  server.repo.db.prepare("UPDATE workspaces SET slug = ? WHERE id = ?").run(slug, id);
  return id;
}

function sessionCookieFrom(setCookie: string[]): string {
  return setCookie.map((header) => header.split(";")[0]).join("; ");
}

describe("saml: configuration and metadata", () => {
  it("is disabled when required settings are missing, and all routes fail closed", async () => {
    const server = await startTestServer({ saml: unconfiguredSaml() });
    const providers = await api<{ saml: boolean; password: boolean }>(server.baseUrl, "GET", "/api/v1/auth/providers");
    assert.equal(providers.status, 200);
    assert.equal(providers.body.saml, false);
    assert.equal(providers.body.password, true);

    const start = await fetch(`${server.baseUrl}/api/auth/saml`, { redirect: "manual" });
    assert.equal(start.status, 404);
    const metadata = await fetch(`${server.baseUrl}/api/auth/saml/metadata`);
    assert.equal(metadata.status, 404);
    const acs = await postAcs(server, "<xml/>", "relay", "relay");
    assert.equal(acs.status, 404);
    assert.equal(errorCode(acs.body), "not_found");
    await server.close();
  });

  it("parses role map, clamps the default role and rejects unusable certificates", () => {
    const parsed = loadSamlConfig({
      SAML_ENTITY_ID: SP_ENTITY_ID,
      SAML_ACS_URL: ACS_URL,
      SAML_IDP_METADATA_XML: "<md:EntityDescriptor/>",
      SAML_ROLE_MAP: '{"admins":"admin","owners":"owner","bad":"root"}',
      SAML_DEFAULT_ROLE: "admin",
    } as NodeJS.ProcessEnv);
    assert.deepEqual(parsed.roleMap, { admins: "admin" });
    assert.equal(parsed.defaultRole, "viewer");
    assert.match(parsed.roleMapWarning ?? "", /owners.*bad/);
    assert.match(parsed.roleMapWarning ?? "", /SAML_DEFAULT_ROLE/);
    assert.equal(samlEnabled(parsed), true);

    const partial = loadSamlConfig({
      SAML_ENTITY_ID: SP_ENTITY_ID,
      SAML_ACS_URL: ACS_URL,
    } as NodeJS.ProcessEnv);
    assert.equal(samlEnabled(partial), false, "no metadata means disabled");

    const badCert = loadSamlConfig({
      SAML_ENTITY_ID: SP_ENTITY_ID,
      SAML_ACS_URL: ACS_URL,
      SAML_IDP_METADATA_XML: "<md:EntityDescriptor/>",
      SAML_IDP_CERTIFICATE: "not-a-certificate",
    } as NodeJS.ProcessEnv);
    assert.equal(samlEnabled(badCert), false);
    assert.match(badCert.configError ?? "", /SAML_IDP_CERTIFICATE/);

    const badAcs = loadSamlConfig({
      SAML_ENTITY_ID: SP_ENTITY_ID,
      SAML_ACS_URL: "ftp://console.example.test/acs",
      SAML_IDP_METADATA_XML: "<md:EntityDescriptor/>",
    } as NodeJS.ProcessEnv);
    assert.equal(samlEnabled(badAcs), false);
    assert.match(badAcs.configError ?? "", /SAML_ACS_URL/);
  });

  it("parses IdP metadata into entity id, SSO URL and signing certificate", () => {
    const key = makeTestKey();
    const metadata = parseIdpMetadata(
      makeIdpMetadataXml({
        entityId: IDP_ENTITY_ID,
        ssoUrl: IDP_SSO_URL,
        certificateBase64: key.certificateBase64,
      }),
    );
    assert.equal(metadata.entityId, IDP_ENTITY_ID);
    assert.equal(metadata.ssoUrl, IDP_SSO_URL);
    assert.equal(metadata.signingCertificates.length, 1);
    assert.ok(new X509Certificate(metadata.signingCertificates[0] as string));

    const noCert = parseIdpMetadata(makeIdpMetadataXml({ entityId: IDP_ENTITY_ID, ssoUrl: IDP_SSO_URL }));
    assert.deepEqual(noCert.signingCertificates, []);

    assert.throws(
      () =>
        parseIdpMetadata(
          `<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${IDP_ENTITY_ID}">` +
            `<md:IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">` +
            `<md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="${IDP_SSO_URL}"></md:SingleSignOnService>` +
            `</md:IDPSSODescriptor></md:EntityDescriptor>`,
        ),
      /HTTP-Redirect/,
    );
  });

  it("serves SP metadata when configured and advertises SAML in providers and discovery", async () => {
    const key = makeTestKey();
    const server = await startTestServer({ saml: configuredSaml(key) });

    const metadata = await fetch(`${server.baseUrl}/api/auth/saml/metadata`);
    assert.equal(metadata.status, 200);
    assert.match(metadata.headers.get("content-type") ?? "", /samlmetadata\+xml/);
    const xml = await metadata.text();
    const parsed = parseXml(xml);
    assert.equal(parsed.localName, "EntityDescriptor");
    assert.equal(parsed.attributes.find((attribute) => attribute.localName === "entityID")?.value, SP_ENTITY_ID);
    assert.match(xml, /AssertionConsumerService/);
    assert.match(xml, /urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST/);
    assert.match(xml, /WantAssertionsSigned="false"/);
    assert.ok(xml.includes(ACS_URL));

    const providers = await api<{ saml: boolean }>(server.baseUrl, "GET", "/api/v1/auth/providers");
    assert.equal(providers.body.saml, true);

    const discovery = await api<{ auth: { saml: boolean } }>(server.baseUrl, "GET", "/.well-known/dirgha.json");
    assert.equal(discovery.body.auth.saml, true);

    await server.close();
  });

  it("fetches metadata from a URL once, caches it and uses its signing certificate", async () => {
    const key = makeTestKey();
    let fetches = 0;
    const metadataXml = makeIdpMetadataXml({
      entityId: IDP_ENTITY_ID,
      ssoUrl: IDP_SSO_URL,
      certificateBase64: key.certificateBase64,
    });
    const stub: Server = createServer((_req, res) => {
      fetches += 1;
      res.writeHead(200, { "content-type": "application/samlmetadata+xml", connection: "close" });
      res.end(metadataXml);
    });
    await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", () => resolve()));
    const baseUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
    const saml = loadSamlConfig({
      SAML_ENTITY_ID: SP_ENTITY_ID,
      SAML_ACS_URL: ACS_URL,
      SAML_IDP_METADATA_URL: `${baseUrl}/metadata`,
      SAML_ROLE_MAP: JSON.stringify({ "dirgha-approvers": "approver" }),
    } as NodeJS.ProcessEnv);
    const server = await startTestServer({ saml });

    const first = await signIn(server, key);
    assert.equal(first.finished.status, 303, JSON.stringify(first.finished.body));
    assert.equal(fetches, 1);
    const second = await signIn(server, key);
    assert.equal(second.finished.status, 303, JSON.stringify(second.finished.body));
    assert.equal(fetches, 1, "the second sign-in reused the cached metadata");

    await server.close();
    stub.closeAllConnections();
    await new Promise<void>((resolve) => stub.close(() => resolve()));
  });

  it("refuses a metadata URL that redirects", async () => {
    const key = makeTestKey();
    const metadataXml = makeIdpMetadataXml({
      entityId: IDP_ENTITY_ID,
      ssoUrl: IDP_SSO_URL,
      certificateBase64: key.certificateBase64,
    });
    const stub: Server = createServer((req, res) => {
      if (req.url === "/redirect") {
        res.writeHead(302, { location: "/metadata", connection: "close" });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/samlmetadata+xml", connection: "close" });
      res.end(metadataXml);
    });
    await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", () => resolve()));
    const baseUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
    const saml = loadSamlConfig({
      SAML_ENTITY_ID: SP_ENTITY_ID,
      SAML_ACS_URL: ACS_URL,
      SAML_IDP_METADATA_URL: `${baseUrl}/redirect`,
    } as NodeJS.ProcessEnv);
    const server = await startTestServer({ saml });
    const response = await fetch(`${server.baseUrl}/api/auth/saml`, { redirect: "manual" });
    assert.equal(response.status, 502);
    const body = await response.json();
    assert.equal(errorCode(body), "saml_provider_unavailable");
    assert.match(errorMessage(body), /redirect/i);
    await server.close();
    stub.closeAllConnections();
    await new Promise<void>((resolve) => stub.close(() => resolve()));
  });

  it("refreshes metadata after the TTL and serves stale metadata only within the grace window", async () => {
    const key = makeTestKey();
    const metadataXml = makeIdpMetadataXml({
      entityId: IDP_ENTITY_ID,
      ssoUrl: IDP_SSO_URL,
      certificateBase64: key.certificateBase64,
    });
    let fetches = 0;
    let fail = false;
    const stub: Server = createServer((_req, res) => {
      fetches += 1;
      if (fail) {
        res.writeHead(503, { connection: "close" });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/samlmetadata+xml", connection: "close" });
      res.end(metadataXml);
    });
    await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", () => resolve()));
    const baseUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
    const provider = new SamlProvider(
      loadSamlConfig({
        SAML_ENTITY_ID: SP_ENTITY_ID,
        SAML_ACS_URL: ACS_URL,
        SAML_IDP_METADATA_URL: `${baseUrl}/metadata`,
        SAML_METADATA_TTL_SECONDS: "1",
      } as NodeJS.ProcessEnv),
    );

    const first = await provider.metadata(1_000);
    assert.equal(first.entityId, IDP_ENTITY_ID);
    assert.equal(fetches, 1);
    await provider.metadata(1_500);
    assert.equal(fetches, 1, "metadata inside the TTL is cached");

    fail = true;
    const stale = await provider.metadata(2_000);
    assert.equal(stale.entityId, IDP_ENTITY_ID);
    assert.equal(fetches, 2, "metadata is refetched after the TTL");
    await assert.rejects(() => provider.metadata(1_000 + 3_600_001), /unavailable|HTTP 503/);

    stub.closeAllConnections();
    await new Promise<void>((resolve) => stub.close(() => resolve()));
  });

  it("accepts a signature from either configured certificate during rotation", async () => {
    const oldKey = makeTestKey();
    const newKey = makeTestKey();
    const saml = loadSamlConfig({
      SAML_ENTITY_ID: SP_ENTITY_ID,
      SAML_ACS_URL: ACS_URL,
      SAML_IDP_METADATA_XML: makeIdpMetadataXml({ entityId: IDP_ENTITY_ID, ssoUrl: IDP_SSO_URL }),
      SAML_IDP_CERTIFICATE: `${oldKey.certificatePem}\n${newKey.certificatePem}`,
    } as NodeJS.ProcessEnv);
    const server = await startTestServer({ saml });
    const first = await signIn(server, oldKey);
    assert.equal(first.finished.status, 303, JSON.stringify(first.finished.body));
    const second = await signIn(server, newKey);
    assert.equal(second.finished.status, 303, JSON.stringify(second.finished.body));
    await server.close();
  });

  it("fails closed when the metadata URL is unreachable", async () => {
    const saml = loadSamlConfig({
      SAML_ENTITY_ID: SP_ENTITY_ID,
      SAML_ACS_URL: ACS_URL,
      SAML_IDP_METADATA_URL: "http://127.0.0.1:9/metadata",
    } as NodeJS.ProcessEnv);
    const server = await startTestServer({ saml });
    const response = await fetch(`${server.baseUrl}/api/auth/saml`, { redirect: "manual" });
    assert.equal(response.status, 502);
    const body = await response.json();
    assert.equal(errorCode(body), "saml_provider_unavailable");
    await server.close();
  });

  it("uses SAML_IDP_CERTIFICATE when the metadata carries no certificate", async () => {
    const key = makeTestKey();
    const saml = loadSamlConfig({
      SAML_ENTITY_ID: SP_ENTITY_ID,
      SAML_ACS_URL: ACS_URL,
      SAML_IDP_METADATA_XML: makeIdpMetadataXml({ entityId: IDP_ENTITY_ID, ssoUrl: IDP_SSO_URL }),
      SAML_IDP_CERTIFICATE: key.certificatePem,
    } as NodeJS.ProcessEnv);
    const server = await startTestServer({ saml });
    const { finished } = await signIn(server, key);
    assert.equal(finished.status, 303, JSON.stringify(finished.body));
    await server.close();

    const noCert = await startTestServer({
      saml: loadSamlConfig({
        SAML_ENTITY_ID: SP_ENTITY_ID,
        SAML_ACS_URL: ACS_URL,
        SAML_IDP_METADATA_XML: makeIdpMetadataXml({ entityId: IDP_ENTITY_ID, ssoUrl: IDP_SSO_URL }),
      } as NodeJS.ProcessEnv),
    });
    const failed = await fetch(`${noCert.baseUrl}/api/auth/saml`, { redirect: "manual" });
    assert.equal(failed.status, 502);
    const failedBody = await failed.json();
    assert.equal(errorCode(failedBody), "saml_provider_unavailable");
    await noCert.close();
  });
});

describe("saml: AuthnRequest and SP metadata builders", () => {
  it("builds an AuthnRequest with the SP entity id, ACS URL and HTTP-POST response binding", () => {
    const xml = buildAuthnRequestXml({
      id: "_req123",
      issueInstant: "2026-12-25T05:00:00.000Z",
      destination: IDP_SSO_URL,
      acsUrl: ACS_URL,
      entityId: SP_ENTITY_ID,
    });
    const parsed = parseXml(xml);
    assert.equal(parsed.localName, "AuthnRequest");
    assert.equal(parsed.namespace, "urn:oasis:names:tc:SAML:2.0:protocol");
    const attr = (name: string) => parsed.attributes.find((attribute) => attribute.localName === name)?.value;
    assert.equal(attr("ID"), "_req123");
    assert.equal(attr("Version"), "2.0");
    assert.equal(attr("Destination"), IDP_SSO_URL);
    assert.equal(attr("AssertionConsumerServiceURL"), ACS_URL);
    assert.equal(attr("EntityID"), SP_ENTITY_ID);
    assert.equal(attr("ProtocolBinding"), "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST");
    assert.ok(xml.includes(`<saml:Issuer>${SP_ENTITY_ID}</saml:Issuer>`));
    assert.ok(xml.includes("urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress"));
  });

  it("builds SP metadata with the configured entity id and ACS URL", () => {
    const xml = buildSpMetadataXml({ entityId: SP_ENTITY_ID, acsUrl: ACS_URL });
    const parsed = parseXml(xml);
    assert.equal(parsed.localName, "EntityDescriptor");
    assert.equal(parsed.attributes.find((attribute) => attribute.localName === "entityID")?.value, SP_ENTITY_ID);
    assert.ok(xml.includes(ACS_URL));
  });
});

describe("saml: happy path", () => {
  it("signs in with a signed assertion, creates the account and issues a working session", async () => {
    const key = makeTestKey();
    const server = await startTestServer({ saml: configuredSaml(key) });
    const flow = await startFlow(server);

    const authn = parseXml(flow.authnRequestXml);
    const attr = (name: string) => authn.attributes.find((attribute) => attribute.localName === name)?.value;
    assert.equal(attr("Destination"), IDP_SSO_URL);
    assert.equal(attr("AssertionConsumerServiceURL"), ACS_URL);
    assert.equal(attr("EntityID"), SP_ENTITY_ID);
    assert.equal(attr("ProtocolBinding"), "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST");
    assert.equal(attr("Version"), "2.0");

    const xml = buildSamlResponse({
      idpEntityId: IDP_ENTITY_ID,
      spEntityId: SP_ENTITY_ID,
      acsUrl: ACS_URL,
      requestId: flow.requestId,
      key,
    });
    const finished = await postAcs(server, xml, flow.relayState, flow.cookie);
    assert.equal(finished.status, 303, JSON.stringify(finished.body));
    assert.equal(finished.location, "/api/v1/auth/me");
    const cookie = sessionCookieFrom(finished.setCookie);
    assert.ok(cookie.includes("dirgha_session="));
    assert.ok(cookie.includes("dirgha_csrf="));

    const me = await api<{
      user: { email: string; name: string };
      stepUp: { active: boolean; verifiedAt: string | null };
    }>(server.baseUrl, "GET", "/api/v1/auth/me", { cookie });
    assert.equal(me.status, 200);
    assert.equal(me.body.user.email, "ada@example.com");
    assert.equal(me.body.user.name, "Ada Lovelace");
    assert.equal(me.body.stepUp.active, false, "SSO login does not grant approval step-up");

    const identity = server.repo.identityByProvider("saml", `${IDP_ENTITY_ID}#idp-user-1`);
    assert.ok(identity, "a saml identity row was recorded");
    assert.equal(identity?.email, "ada@example.com");
    const assertionRow = server.repo.db
      .prepare("SELECT assertion_id FROM saml_assertions")
      .all() as Array<{ assertion_id: string }>;
    assert.equal(assertionRow.length, 1);

    await server.close();
  });

  it("links a verified email to an existing account without creating a duplicate", async () => {
    const key = makeTestKey();
    const server = await startTestServer({ saml: configuredSaml(key) });
    const existing = await registerUser(server, "ada@example.com");
    const { finished } = await signIn(server, key);
    assert.equal(finished.status, 303, JSON.stringify(finished.body));
    const identity = server.repo.identityByProvider("saml", `${IDP_ENTITY_ID}#idp-user-1`);
    assert.equal(identity?.userId, existing.user.id);
    assert.equal(server.repo.userByEmail("ada@example.com")?.id, existing.user.id);
    await server.close();
  });

  it("accepts a signed Response with an unsigned Assertion", async () => {
    const key = makeTestKey();
    const server = await startTestServer({ saml: configuredSaml(key) });
    const { finished } = await signIn(server, key, { sign: "response" });
    assert.equal(finished.status, 303, JSON.stringify(finished.body));
    assert.ok(server.repo.userByEmail("ada@example.com"));
    await server.close();
  });

  it("accepts both Response and Assertion signatures", async () => {
    const key = makeTestKey();
    const server = await startTestServer({ saml: configuredSaml(key) });
    const { finished } = await signIn(server, key, { sign: "both" });
    assert.equal(finished.status, 303, JSON.stringify(finished.body));
    await server.close();
  });

  it("accepts an ECDSA-signed assertion", async () => {
    const key = makeTestKey("ec");
    const server = await startTestServer({ saml: configuredSaml(key) });
    const { finished } = await signIn(server, key);
    assert.equal(finished.status, 303, JSON.stringify(finished.body));
    await server.close();
  });

  it("accepts inclusive canonicalization for assertion and response signatures", async () => {
    const key = makeTestKey();
    const server = await startTestServer({ saml: configuredSaml(key) });
    const assertionSigned = await signIn(server, key, { c14n: "inclusive" });
    assert.equal(assertionSigned.finished.status, 303, JSON.stringify(assertionSigned.finished.body));
    const responseSigned = await signIn(server, key, { sign: "response", c14n: "inclusive" });
    assert.equal(responseSigned.finished.status, 303, JSON.stringify(responseSigned.finished.body));
    await server.close();
  });

  it("preserves whitespace inside a signed assertion", async () => {
    const key = makeTestKey();
    const server = await startTestServer({ saml: configuredSaml(key) });
    const { finished } = await signIn(server, key, { pretty: true });
    assert.equal(finished.status, 303, JSON.stringify(finished.body));
    await server.close();
  });

  it("sets the state cookie SameSite=None and Secure when secure cookies are enabled", async () => {
    const key = makeTestKey();
    const server = await startTestServer({ saml: configuredSaml(key), secureCookies: true });
    const response = await fetch(`${server.baseUrl}/api/auth/saml`, { redirect: "manual" });
    assert.equal(response.status, 303);
    const cookie = response.headers.getSetCookie?.().find((header) => header.startsWith("dirgha_oauth="));
    assert.ok(cookie);
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /Secure/);
    assert.match(cookie, /SameSite=None/);
    await server.close();
  });

  it("maps groups to roles and re-applies them on the next sign-in", async () => {
    const key = makeTestKey();
    const server = await startTestServer({ saml: configuredSaml(key, { workspaceSlug: "acme" }) });
    const owner = await registerUser(server, "owner@example.com");
    const workspaceId = await createWorkspaceFor(server, owner, "Acme", "acme");

    const first = await signIn(server, key, { groups: ["dirgha-approvers"] });
    assert.equal(first.finished.status, 303, JSON.stringify(first.finished.body));
    const user = server.repo.userByEmail("ada@example.com");
    assert.ok(user);
    assert.equal(server.repo.memberRole(workspaceId, user.id), "approver");

    const second = await signIn(server, key, { groups: ["dirgha-admins", "dirgha-approvers"] });
    assert.equal(second.finished.status, 303, JSON.stringify(second.finished.body));
    assert.equal(server.repo.memberRole(workspaceId, user.id), "admin");

    const third = await signIn(server, key, { groups: ["unmapped-group"] });
    assert.equal(third.finished.status, 303, JSON.stringify(third.finished.body));
    assert.equal(server.repo.memberRole(workspaceId, user.id), "viewer");

    await server.close();
  });

  it("removes SSO-owned access when a user is outside SAML_REQUIRED_GROUPS", async () => {
    const key = makeTestKey();
    const server = await startTestServer({
      saml: configuredSaml(key, { workspaceSlug: "acme", requiredGroups: ["dirgha-approvers"] }),
    });
    const owner = await registerUser(server, "owner@example.com");
    const workspaceId = await createWorkspaceFor(server, owner, "Acme", "acme");

    const denied = await signIn(server, key, { groups: ["dirgha-admins"] });
    assert.equal(denied.finished.status, 303, JSON.stringify(denied.finished.body));
    const user = server.repo.userByEmail("ada@example.com");
    assert.ok(user);
    assert.equal(server.repo.memberRole(workspaceId, user.id), undefined);

    const allowed = await signIn(server, key, { groups: ["dirgha-approvers"] });
    assert.equal(allowed.finished.status, 303, JSON.stringify(allowed.finished.body));
    assert.equal(server.repo.memberRole(workspaceId, user.id), "approver");

    const removed = await signIn(server, key, { groups: ["dirgha-admins"] });
    assert.equal(removed.finished.status, 303, JSON.stringify(removed.finished.body));
    assert.equal(server.repo.memberRole(workspaceId, user.id), undefined);
    await server.close();
  });

  it("never overwrites a membership a human set by hand", async () => {
    const key = makeTestKey();
    const server = await startTestServer({ saml: configuredSaml(key, { workspaceSlug: "acme" }) });
    const owner = await registerUser(server, "owner@example.com");
    const workspaceId = await createWorkspaceFor(server, owner, "Acme", "acme");
    const first = await signIn(server, key, { groups: ["dirgha-approvers"] });
    assert.equal(first.finished.status, 303);
    const user = server.repo.userByEmail("ada@example.com");
    assert.ok(user);
    server.repo.addMember({ workspaceId, userId: user.id, role: "admin", createdAt: new Date().toISOString() });
    const second = await signIn(server, key, { groups: ["unmapped-group"] });
    assert.equal(second.finished.status, 303);
    assert.equal(server.repo.memberRole(workspaceId, user.id), "admin");
    await server.close();
  });

  it("uses NameID as the email when no email attribute is present", async () => {
    const key = makeTestKey();
    const server = await startTestServer({ saml: configuredSaml(key) });
    const { finished } = await signIn(server, key, {
      nameId: "ada@example.com",
      omitDefaultAttributes: true,
      attributes: [{ name: "groups", values: ["dirgha-approvers"] }],
    });
    assert.equal(finished.status, 303, JSON.stringify(finished.body));
    assert.ok(server.repo.userByEmail("ada@example.com"));
    await server.close();
  });

  it("reads configured email, name and group attribute names", async () => {
    const key = makeTestKey();
    const server = await startTestServer({
      saml: configuredSaml(key, {
        emailAttribute: "mail",
        nameAttribute: "cn",
        groupAttribute: "roles",
      }),
    });
    const { finished } = await signIn(server, key, {
      omitDefaultAttributes: true,
      attributes: [
        { name: "mail", values: ["grace@example.com"] },
        { name: "cn", values: ["Grace Hopper"] },
        { name: "roles", values: ["dirgha-admins"] },
      ],
    });
    assert.equal(finished.status, 303, JSON.stringify(finished.body));
    const user = server.repo.userByEmail("grace@example.com");
    assert.ok(user);
    assert.equal(user?.name, "Grace Hopper");
    await server.close();
  });

  it("refuses a sign-in when SAML_WORKSPACE names no workspace", async () => {
    const key = makeTestKey();
    const server = await startTestServer({ saml: configuredSaml(key, { workspaceSlug: "does-not-exist" }) });
    const { finished } = await signIn(server, key);
    assert.equal(finished.status, 409);
    assert.equal(errorCode(finished.body), "saml_workspace_missing");
    assert.equal(server.repo.userByEmail("ada@example.com"), undefined);
    await server.close();
  });
});

describe("saml: assertion validation", () => {
  it("rejects an unsigned assertion", async () => {
    const key = makeTestKey();
    const server = await startTestServer({ saml: configuredSaml(key) });
    const { finished } = await signIn(server, key, { sign: "none" });
    assert.equal(finished.status, 401);
    assert.equal(errorCode(finished.body), "saml_assertion_invalid");
    assert.equal(errorReason(finished.body), "unsigned");
    assert.equal(server.repo.userByEmail("ada@example.com"), undefined);
    await server.close();
  });

  it("rejects an expired assertion", async () => {
    const key = makeTestKey();
    const server = await startTestServer({ saml: configuredSaml(key) });
    const now = Date.now();
    const past = new Date(now - 600_000).toISOString();
    const { finished } = await signIn(server, key, {
      nowMs: now,
      conditionsNotBefore: new Date(now - 1_200_000).toISOString(),
      conditionsNotOnOrAfter: past,
      subjectNotOnOrAfter: past,
    });
    assert.equal(finished.status, 401);
    assert.equal(errorReason(finished.body), "expired");
    assert.equal(server.repo.userByEmail("ada@example.com"), undefined);
    await server.close();
  });

  it("rejects an assertion that is not valid yet", async () => {
    const key = makeTestKey();
    const server = await startTestServer({ saml: configuredSaml(key) });
    const now = Date.now();
    const { finished } = await signIn(server, key, {
      nowMs: now,
      conditionsNotBefore: new Date(now + 600_000).toISOString(),
    });
    assert.equal(finished.status, 401);
    assert.equal(errorReason(finished.body), "not_yet_valid");
    await server.close();
  });

  it("rejects a wrong audience", async () => {
    const key = makeTestKey();
    const server = await startTestServer({ saml: configuredSaml(key) });
    const { finished } = await signIn(server, key, { audience: "https://other-sp.example.test" });
    assert.equal(finished.status, 401);
    assert.equal(errorReason(finished.body), "audience_mismatch");
    assert.equal(server.repo.userByEmail("ada@example.com"), undefined);
    await server.close();
  });

  it("rejects a wrong InResponseTo", async () => {
    const key = makeTestKey();
    const server = await startTestServer({ saml: configuredSaml(key) });
    const { finished } = await signIn(server, key, { inResponseTo: "_some-other-request" });
    assert.equal(finished.status, 401);
    assert.equal(errorReason(finished.body), "in_response_to_mismatch");
    await server.close();
  });

  it("rejects a wrong recipient and a wrong destination", async () => {
    const key = makeTestKey();
    const server = await startTestServer({ saml: configuredSaml(key) });
    const wrongRecipient = await signIn(server, key, { recipient: "https://other.example.test/acs" });
    assert.equal(wrongRecipient.finished.status, 401);
    assert.equal(errorReason(wrongRecipient.finished.body), "recipient_mismatch");
    const wrongDestination = await signIn(server, key, { destination: "https://other.example.test/acs" });
    assert.equal(wrongDestination.finished.status, 401);
    assert.equal(errorReason(wrongDestination.finished.body), "destination_mismatch");
    await server.close();
  });

  it("rejects a wrong issuer", async () => {
    const key = makeTestKey();
    const server = await startTestServer({ saml: configuredSaml(key) });
    const { finished } = await signIn(server, key, { issuer: "https://imposter.example.test/metadata" });
    assert.equal(finished.status, 401);
    assert.equal(errorReason(finished.body), "issuer_mismatch");
    await server.close();
  });

  it("rejects a signature made with a different key", async () => {
    const key = makeTestKey();
    const other = makeTestKey();
    const server = await startTestServer({ saml: configuredSaml(key) });
    const { finished } = await signIn(server, other);
    assert.equal(finished.status, 401);
    assert.equal(errorReason(finished.body), "signature_invalid");
    assert.equal(server.repo.userByEmail("ada@example.com"), undefined);
    await server.close();
  });

  it("rejects a tampered assertion", async () => {
    const key = makeTestKey();
    const server = await startTestServer({ saml: configuredSaml(key) });
    const { finished } = await signIn(server, key, {
      tamper: (xml) => xml.replace("ada@example.com", "mallory@example.com"),
    });
    assert.equal(finished.status, 401);
    assert.equal(errorReason(finished.body), "digest_mismatch");
    assert.equal(server.repo.userByEmail("mallory@example.com"), undefined);
    await server.close();
  });

  it("rejects a duplicate ID and multiple assertions", async () => {
    const key = makeTestKey();
    const server = await startTestServer({ saml: configuredSaml(key) });
    const duplicate = await signIn(server, key, { duplicateId: true });
    assert.equal(duplicate.finished.status, 401);
    assert.equal(errorReason(duplicate.finished.body), "duplicate_id");
    const multiple = await signIn(server, key, { extraAssertion: true });
    assert.equal(multiple.finished.status, 400);
    assert.equal(errorCode(multiple.finished.body), "saml_response_invalid");
    assert.equal(errorReason(multiple.finished.body), "multiple_assertions");
    await server.close();
  });

  it("rejects a non-success status and SHA-1 signatures", async () => {
    const key = makeTestKey();
    const server = await startTestServer({ saml: configuredSaml(key) });
    const failedStatus = await signIn(server, key, {
      status: "urn:oasis:names:tc:SAML:2.0:status:AuthnFailed",
    });
    assert.equal(failedStatus.finished.status, 400);
    assert.equal(errorReason(failedStatus.finished.body), "status_not_success");

    const sha1 = await signIn(server, key, {
      tamper: (xml) =>
        xml.replace(
          "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256",
          "http://www.w3.org/2000/09/xmldsig#rsa-sha1",
        ),
    });
    assert.equal(sha1.finished.status, 401);
    assert.equal(errorReason(sha1.finished.body), "unsupported_algorithm");
    assert.match(errorMessage(sha1.finished.body), /SHA-1/);
    await server.close();
  });

  it("rejects a replayed assertion ID even inside a fresh Response", async () => {
    const key = makeTestKey();
    const server = await startTestServer({ saml: configuredSaml(key) });
    const assertionId = "_replayed_assertion";
    const first = await signIn(server, key, { assertionId });
    assert.equal(first.finished.status, 303, JSON.stringify(first.finished.body));
    const second = await signIn(server, key, { assertionId });
    assert.equal(second.finished.status, 401);
    assert.equal(errorCode(second.finished.body), "saml_assertion_replayed");
    assert.equal(server.repo.userByEmail("ada@example.com")?.id !== undefined, true);
    await server.close();
  });

  it("rejects a replay inside the clock-skew window after NotOnOrAfter", async () => {
    const key = makeTestKey();
    const server = await startTestServer({ saml: configuredSaml(key) });
    const now = Date.now();
    const expiredBy30s = new Date(now - 30_000).toISOString();
    const options = {
      assertionId: "_skew_replay_assertion",
      conditionsNotBefore: new Date(now - 120_000).toISOString(),
      conditionsNotOnOrAfter: expiredBy30s,
      subjectNotOnOrAfter: expiredBy30s,
    };
    const first = await signIn(server, key, options);
    assert.equal(first.finished.status, 303, JSON.stringify(first.finished.body));
    const second = await signIn(server, key, options);
    assert.equal(second.finished.status, 401);
    assert.equal(errorCode(second.finished.body), "saml_assertion_replayed");
    await server.close();
  });

  it("refuses a signature that references another element or uses an unknown transform", async () => {
    const key = makeTestKey();
    const server = await startTestServer({ saml: configuredSaml(key) });
    const reference = await signIn(server, key, {
      tamper: (xml) => xml.replace(/URI="#_assertion_[^"]+"/, 'URI="#_other"'),
    });
    assert.equal(reference.finished.status, 401);
    assert.equal(errorReason(reference.finished.body), "reference_mismatch");

    const transform = await signIn(server, key, {
      tamper: (xml) =>
        xml.replace(
          "http://www.w3.org/2000/09/xmldsig#enveloped-signature",
          "http://www.w3.org/2001/10/xml-exc-c14n#WithComments",
        ),
    });
    assert.equal(transform.finished.status, 401);
    assert.equal(errorReason(transform.finished.body), "unsupported_algorithm");

    const comments = await signIn(server, key, {
      tamper: (xml) =>
        xml.replace(
          "http://www.w3.org/2001/10/xml-exc-c14n#",
          "http://www.w3.org/2001/10/xml-exc-c14n#WithComments",
        ),
    });
    assert.equal(comments.finished.status, 401);
    assert.equal(errorReason(comments.finished.body), "unsupported_algorithm");
    await server.close();
  });

  it("consumes RelayState once and requires the browser cookie to match", async () => {
    const key = makeTestKey();
    const server = await startTestServer({ saml: configuredSaml(key) });
    const flow = await startFlow(server);
    const xml = buildSamlResponse({
      idpEntityId: IDP_ENTITY_ID,
      spEntityId: SP_ENTITY_ID,
      acsUrl: ACS_URL,
      requestId: flow.requestId,
      key,
    });

    const wrongCookie = await postAcs(server, xml, flow.relayState, "not-the-relay-state");
    assert.equal(wrongCookie.status, 400);
    assert.match(errorMessage(wrongCookie.body), /RelayState does not match/);

    const noCookie = await postAcs(server, xml, flow.relayState);
    assert.equal(noCookie.status, 400);

    const first = await postAcs(server, xml, flow.relayState, flow.cookie);
    assert.equal(first.status, 303, JSON.stringify(first.body));
    const replay = await postAcs(server, xml, flow.relayState, flow.cookie);
    assert.equal(replay.status, 400);
    assert.match(errorMessage(replay.body), /already used|unknown/i);
    await server.close();
  });

  it("rejects malformed or missing SAMLResponse payloads", async () => {
    const key = makeTestKey();
    const server = await startTestServer({ saml: configuredSaml(key) });
    const flow = await startFlow(server);
    const badBase64 = await postAcs(server, "not base64!!", flow.relayState, flow.cookie);
    assert.equal(badBase64.status, 400);
    assert.equal(errorCode(badBase64.body), "saml_response_invalid");

    const response = await fetch(`${server.baseUrl}/api/auth/saml/acs`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ RelayState: flow.relayState }).toString(),
    });
    assert.equal(response.status, 400);
    await server.close();
  });
});

describe("saml: XML parser, canonicalizer and XMLDSig", () => {
  it("rejects DTD and entity declarations", () => {
    assert.throws(
      () => parseXml('<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><foo>&xxe;</foo>'),
      /DTD or entity/,
    );
    assert.throws(() => parseXml("<foo>&unknown;</foo>"), /Unknown XML entity/);
  });

  it("normalizes literal attribute whitespace but keeps character references", () => {
    const parsed = parseXml(`<foo a="x\ty\nz" b="x&#x9;y&#xA;z"/>`);
    const value = (name: string) => parsed.attributes.find((attribute) => attribute.name === name)?.value;
    assert.equal(value("a"), "x y z");
    assert.equal(value("b"), "x\ty\nz");
  });

  it("canonicalizes attributes and namespaces deterministically", () => {
    const xml = `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" Version="2.0" ID="_1"><saml:Issuer>idp</saml:Issuer></saml:Assertion>`;
    const parsed = parseXml(xml);
    assert.equal(
      canonicalize(parsed, { algorithm: "exclusive" }),
      `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_1" Version="2.0"><saml:Issuer>idp</saml:Issuer></saml:Assertion>`,
    );
    assert.equal(
      canonicalize(parsed, { algorithm: "inclusive" }),
      `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_1" Version="2.0"><saml:Issuer>idp</saml:Issuer></saml:Assertion>`,
    );
  });

  it("verifies a signed assertion directly and refuses a wrong certificate", () => {
    const key = makeTestKey();
    const other = makeTestKey();
    const xml = buildSamlResponse({
      idpEntityId: IDP_ENTITY_ID,
      spEntityId: SP_ENTITY_ID,
      acsUrl: ACS_URL,
      requestId: "_req",
      key,
    });
    const parsed = parseXml(xml);
    const assertion = parsed.children.find(
      (child) => child.type === "element" && child.localName === "Assertion",
    );
    assert.ok(assertion && assertion.type === "element");
    const signature = assertion.children.find(
      (child) => child.type === "element" && child.namespace === XMLDSIG_NS && child.localName === "Signature",
    );
    assert.ok(signature && signature.type === "element");
    verifyXmlSignature({
      signedElement: assertion,
      signature,
      certificates: [new X509Certificate(key.certificatePem)],
    });
    assert.throws(
      () =>
        verifyXmlSignature({
          signedElement: assertion,
          signature,
          certificates: [new X509Certificate(other.certificatePem)],
        }),
      /does not verify/,
    );
  });

  it("validates a Response directly with the exported validator", () => {
    const key = makeTestKey();
    const xml = buildSamlResponse({
      idpEntityId: IDP_ENTITY_ID,
      spEntityId: SP_ENTITY_ID,
      acsUrl: ACS_URL,
      requestId: "_req",
      key,
    });
    const validated = validateSamlResponse({
      xml,
      config: configuredSaml(key),
      metadata: parseIdpMetadata(
        makeIdpMetadataXml({
          entityId: IDP_ENTITY_ID,
          ssoUrl: IDP_SSO_URL,
          certificateBase64: key.certificateBase64,
        }),
      ),
      certificates: [new X509Certificate(key.certificatePem)],
      requestId: "_req",
      nowMs: Date.now(),
    });
    assert.equal(validated.email, "ada@example.com");
    assert.equal(validated.nameId, "idp-user-1");
    assert.deepEqual(validated.groups, ["dirgha-approvers"]);
  });
});
