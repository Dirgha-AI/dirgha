/**
 * Test-only SAML fixtures: a throwaway self-signed IdP certificate generated at
 * runtime (no key material is committed) and a Response/Assertion builder that
 * emits canonical XML and signs it with node:crypto.
 */

import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import {
  SAML_ASSERTION_NS,
  SAML_BEARER_METHOD,
  SAML_BINDING_REDIRECT,
  SAML_METADATA_NS,
  SAML_NAMEID_EMAIL,
  SAML_PROTOCOL_NS,
  SAML_STATUS_SUCCESS,
} from "../src/auth/saml-constants.ts";
import {
  C14N_NS,
  ENVELOPED_SIGNATURE_TRANSFORM,
  EXC_C14N_NS,
  XMLDSIG_NS,
  escapeXmlAttribute,
  escapeXmlText,
} from "../src/auth/saml-xml.ts";

export interface TestKey {
  keyType: "rsa" | "ec";
  privateKey: KeyObject;
  publicKey: KeyObject;
  certificatePem: string;
  certificateBase64: string;
}

function derLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining = Math.floor(remaining / 256);
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function der(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

function derSequence(...items: Buffer[]): Buffer {
  return der(0x30, Buffer.concat(items));
}

function derSet(...items: Buffer[]): Buffer {
  return der(0x31, Buffer.concat(items));
}

function derInteger(value: number): Buffer {
  const bytes: number[] = [];
  let remaining = value;
  if (remaining === 0) bytes.push(0);
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining = Math.floor(remaining / 256);
  }
  if ((bytes[0] as number) & 0x80) bytes.unshift(0);
  return der(0x02, Buffer.from(bytes));
}

function derOid(oid: string): Buffer {
  const parts = oid.split(".").map(Number);
  const out: number[] = [(parts[0] as number) * 40 + (parts[1] as number)];
  for (const part of parts.slice(2)) {
    if (part < 128) {
      out.push(part);
      continue;
    }
    const stack: number[] = [];
    let remaining = part;
    while (remaining > 0) {
      stack.unshift(remaining & 0x7f);
      remaining = Math.floor(remaining / 128);
    }
    for (let index = 0; index < stack.length - 1; index += 1) {
      stack[index] = (stack[index] as number) | 0x80;
    }
    out.push(...stack);
  }
  return der(0x06, Buffer.from(out));
}

function derNull(): Buffer {
  return Buffer.from([0x05, 0x00]);
}

function derUtf8(value: string): Buffer {
  return der(0x0c, Buffer.from(value, "utf8"));
}

function derBitString(content: Buffer): Buffer {
  return der(0x03, Buffer.concat([Buffer.from([0x00]), content]));
}

function derUtcTime(date: Date): Buffer {
  const pad = (value: number) => String(value).padStart(2, "0");
  const text =
    `${pad(date.getUTCFullYear() % 100)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return der(0x17, Buffer.from(text, "ascii"));
}

function pemFromDer(derBytes: Buffer): string {
  const base64 = derBytes.toString("base64");
  const lines = base64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----`;
}

export function makeTestKey(keyType: "rsa" | "ec" = "rsa"): TestKey {
  const pair =
    keyType === "ec"
      ? generateKeyPairSync("ec", { namedCurve: "prime256v1" })
      : generateKeyPairSync("rsa", { modulusLength: 2048 });
  const { privateKey, publicKey } = pair;
  const sigAlg =
    keyType === "ec"
      ? derSequence(derOid("1.2.840.10045.4.3.2"))
      : derSequence(derOid("1.2.840.113549.1.1.11"), derNull());
  const name = derSequence(derSet(derSequence(derOid("2.5.4.3"), derUtf8("Dirgha Test IdP"))));
  const now = Date.now();
  const validity = derSequence(
    derUtcTime(new Date(now - 86_400_000)),
    derUtcTime(new Date(now + 365 * 86_400_000)),
  );
  const spki = publicKey.export({ type: "spki", format: "der" }) as Buffer;
  const tbs = derSequence(der(0xa0, derInteger(2)), derInteger(1), sigAlg, name, validity, name, spki);
  const signature = sign("sha256", tbs, privateKey);
  const certificateDer = derSequence(tbs, sigAlg, derBitString(signature));
  return {
    keyType,
    privateKey,
    publicKey,
    certificatePem: pemFromDer(certificateDer),
    certificateBase64: certificateDer.toString("base64"),
  };
}

export function makeIdpMetadataXml(input: {
  entityId: string;
  ssoUrl: string;
  certificateBase64?: string;
}): string {
  const keyDescriptor = input.certificateBase64
    ? `<md:KeyDescriptor use="signing"><ds:KeyInfo xmlns:ds="${XMLDSIG_NS}"><ds:X509Data><ds:X509Certificate>${input.certificateBase64}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor>`
    : "";
  return (
    `<md:EntityDescriptor xmlns:md="${SAML_METADATA_NS}" entityID="${escapeXmlAttribute(input.entityId)}">` +
    `<md:IDPSSODescriptor protocolSupportEnumeration="${SAML_PROTOCOL_NS}">` +
    keyDescriptor +
    `<md:SingleSignOnService Binding="${SAML_BINDING_REDIRECT}" Location="${escapeXmlAttribute(input.ssoUrl)}"></md:SingleSignOnService>` +
    `</md:IDPSSODescriptor>` +
    `</md:EntityDescriptor>`
  );
}

export interface SamlResponseOptions {
  idpEntityId: string;
  spEntityId: string;
  acsUrl: string;
  requestId: string;
  assertionId?: string;
  responseId?: string;
  nameId?: string;
  email?: string;
  displayName?: string;
  groups?: string[];
  nowMs?: number;
  issueInstant?: string;
  conditionsNotBefore?: string;
  conditionsNotOnOrAfter?: string;
  subjectNotOnOrAfter?: string;
  audience?: string;
  recipient?: string;
  inResponseTo?: string;
  destination?: string | null;
  responseInResponseTo?: string | null;
  issuer?: string;
  sign?: "assertion" | "response" | "both" | "none";
  key?: TestKey;
  c14n?: "exclusive" | "inclusive";
  status?: string;
  includeConditions?: boolean;
  includeAudienceRestriction?: boolean;
  attributes?: Array<{ name: string; values: string[] }>;
  omitDefaultAttributes?: boolean;
  pretty?: boolean;
  duplicateId?: boolean;
  extraAssertion?: boolean;
  tamper?: (xml: string) => string;
}

let cachedDefaultKey: TestKey | null = null;

function defaultKey(): TestKey {
  if (!cachedDefaultKey) cachedDefaultKey = makeTestKey("rsa");
  return cachedDefaultKey;
}

function signElement(input: {
  unsignedXml: string;
  referenceId: string;
  key: TestKey;
  c14n: "exclusive" | "inclusive";
  includeAssertionNamespace: boolean;
}): string {
  const { unsignedXml, referenceId, key, c14n, includeAssertionNamespace } = input;
  const digest = createHash("sha256").update(unsignedXml, "utf8").digest("base64");
  const c14nUri = c14n === "inclusive" ? C14N_NS : EXC_C14N_NS;
  const signatureAlgUri =
    key.keyType === "ec"
      ? "http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256"
      : "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256";
  const signedInfoBody =
    `<ds:CanonicalizationMethod Algorithm="${c14nUri}"></ds:CanonicalizationMethod>` +
    `<ds:SignatureMethod Algorithm="${signatureAlgUri}"></ds:SignatureMethod>` +
    `<ds:Reference URI="#${escapeXmlAttribute(referenceId)}">` +
    `<ds:Transforms><ds:Transform Algorithm="${ENVELOPED_SIGNATURE_TRANSFORM}"></ds:Transform>` +
    `<ds:Transform Algorithm="${c14nUri}"></ds:Transform></ds:Transforms>` +
    `<ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"></ds:DigestMethod>` +
    `<ds:DigestValue>${digest}</ds:DigestValue>` +
    `</ds:Reference>`;
  // SignedInfo is canonicalized as the apex of its own subtree, so the
  // canonical form carries the namespace declarations the ancestors supply.
  // The copy embedded in the document relies on those ancestor declarations
  // instead, which keeps the enclosing element's canonical form identical to
  // its source string.
  const inclusiveNamespaces = includeAssertionNamespace
    ? ` xmlns:ds="${XMLDSIG_NS}" xmlns:saml="${SAML_ASSERTION_NS}" xmlns:samlp="${SAML_PROTOCOL_NS}"`
    : ` xmlns:ds="${XMLDSIG_NS}" xmlns:samlp="${SAML_PROTOCOL_NS}"`;
  const signedInfoCanonical =
    c14n === "inclusive"
      ? `<ds:SignedInfo${inclusiveNamespaces}>${signedInfoBody}</ds:SignedInfo>`
      : `<ds:SignedInfo xmlns:ds="${XMLDSIG_NS}">${signedInfoBody}</ds:SignedInfo>`;
  const signedInfoSource = `<ds:SignedInfo>${signedInfoBody}</ds:SignedInfo>`;
  const signatureBytes =
    key.keyType === "ec"
      ? sign("sha256", Buffer.from(signedInfoCanonical, "utf8"), { key: key.privateKey, dsaEncoding: "ieee-p1363" })
      : sign("sha256", Buffer.from(signedInfoCanonical, "utf8"), key.privateKey);
  return (
    `<ds:Signature xmlns:ds="${XMLDSIG_NS}">` +
    signedInfoSource +
    `<ds:SignatureValue>${signatureBytes.toString("base64")}</ds:SignatureValue>` +
    `<ds:KeyInfo><ds:X509Data><ds:X509Certificate>${key.certificateBase64}</ds:X509Certificate></ds:X509Data></ds:KeyInfo>` +
    `</ds:Signature>`
  );
}

export function buildSamlResponse(options: SamlResponseOptions): string {
  const nowMs = options.nowMs ?? Date.now();
  const issueInstant = options.issueInstant ?? new Date(nowMs).toISOString();
  const conditionsNotBefore = options.conditionsNotBefore ?? new Date(nowMs - 60_000).toISOString();
  const conditionsNotOnOrAfter = options.conditionsNotOnOrAfter ?? new Date(nowMs + 300_000).toISOString();
  const subjectNotOnOrAfter = options.subjectNotOnOrAfter ?? new Date(nowMs + 300_000).toISOString();
  const assertionId = options.assertionId ?? `_assertion_${Math.random().toString(36).slice(2)}`;
  const responseId = options.responseId ?? `_response_${Math.random().toString(36).slice(2)}`;
  const nameId = options.nameId ?? "idp-user-1";
  const email = options.email ?? "ada@example.com";
  const displayName = options.displayName ?? "Ada Lovelace";
  const groups = options.groups ?? ["dirgha-approvers"];
  const audience = options.audience ?? options.spEntityId;
  const recipient = options.recipient ?? options.acsUrl;
  const inResponseTo = options.inResponseTo ?? options.requestId;
  const destination = options.destination === undefined ? options.acsUrl : options.destination;
  const responseInResponseTo =
    options.responseInResponseTo === undefined ? options.requestId : options.responseInResponseTo;
  const issuer = options.issuer ?? options.idpEntityId;
  const signMode = options.sign ?? "assertion";
  const c14n = options.c14n ?? "exclusive";
  const key = options.key ?? defaultKey();

  const attributeList = options.omitDefaultAttributes
    ? [...(options.attributes ?? [])]
    : [
        { name: "email", values: [email] },
        { name: "displayName", values: [displayName] },
        { name: "groups", values: groups },
        ...(options.attributes ?? []),
      ];
  const attributeStatement =
    `<saml:AttributeStatement>` +
    attributeList
      .map(
        (attribute) =>
          `<saml:Attribute Name="${escapeXmlAttribute(attribute.name)}">` +
          attribute.values
            .map((value) => `<saml:AttributeValue>${escapeXmlText(value)}</saml:AttributeValue>`)
            .join("") +
          `</saml:Attribute>`,
      )
      .join("") +
    `</saml:AttributeStatement>`;

  const conditions =
    options.includeConditions === false
      ? ""
      : `<saml:Conditions${options.duplicateId ? ` ID="${escapeXmlAttribute(assertionId)}"` : ""}` +
        ` NotBefore="${conditionsNotBefore}" NotOnOrAfter="${conditionsNotOnOrAfter}">` +
        (options.includeAudienceRestriction === false
          ? ""
          : `<saml:AudienceRestriction><saml:Audience>${escapeXmlText(audience)}</saml:Audience></saml:AudienceRestriction>`) +
        `</saml:Conditions>`;

  const assertionNs =
    c14n === "inclusive" && (signMode === "assertion" || signMode === "both")
      ? `xmlns:saml="${SAML_ASSERTION_NS}" xmlns:samlp="${SAML_PROTOCOL_NS}"`
      : `xmlns:saml="${SAML_ASSERTION_NS}"`;
  const assertionOpen =
    `<saml:Assertion ${assertionNs} ID="${escapeXmlAttribute(assertionId)}"` +
    ` IssueInstant="${issueInstant}" Version="2.0">`;
  const assertionIssuer = `<saml:Issuer>${escapeXmlText(issuer)}</saml:Issuer>`;
  const sep = options.pretty ? "\n" : "";
  const assertionParts = [
    `<saml:Subject>` +
      `<saml:NameID Format="${SAML_NAMEID_EMAIL}">${escapeXmlText(nameId)}</saml:NameID>` +
      `<saml:SubjectConfirmation Method="${SAML_BEARER_METHOD}">` +
      `<saml:SubjectConfirmationData InResponseTo="${escapeXmlAttribute(inResponseTo)}"` +
      ` NotOnOrAfter="${subjectNotOnOrAfter}" Recipient="${escapeXmlAttribute(recipient)}"></saml:SubjectConfirmationData>` +
      `</saml:SubjectConfirmation>` +
      `</saml:Subject>`,
    conditions,
    `<saml:AuthnStatement AuthnInstant="${issueInstant}" SessionIndex="session-1"></saml:AuthnStatement>`,
    attributeStatement,
  ].filter((part) => part.length > 0);
  const assertionUnsigned =
    assertionOpen + [assertionIssuer, ...assertionParts].join(sep) + `</saml:Assertion>`;
  let assertionXml = assertionUnsigned;
  if (signMode === "assertion" || signMode === "both") {
    // The enveloped-signature transform removes only the Signature element;
    // whitespace text nodes around it stay in the digest input.
    const assertionForDigest =
      assertionOpen + [assertionIssuer, "", ...assertionParts].join(sep) + `</saml:Assertion>`;
    const signature = signElement({
      unsignedXml: assertionForDigest,
      referenceId: assertionId,
      key,
      c14n,
      includeAssertionNamespace: true,
    });
    assertionXml =
      assertionOpen + [assertionIssuer, signature, ...assertionParts].join(sep) + `</saml:Assertion>`;
  }

  const extraAssertion = options.extraAssertion
    ? `<saml:Assertion xmlns:saml="${SAML_ASSERTION_NS}" ID="_extra_assertion" IssueInstant="${issueInstant}" Version="2.0">` +
      `<saml:Issuer>${escapeXmlText(issuer)}</saml:Issuer>` +
      `<saml:Subject><saml:NameID Format="${SAML_NAMEID_EMAIL}">${escapeXmlText(nameId)}</saml:NameID>` +
      `<saml:SubjectConfirmation Method="${SAML_BEARER_METHOD}"><saml:SubjectConfirmationData` +
      ` InResponseTo="${escapeXmlAttribute(inResponseTo)}" NotOnOrAfter="${subjectNotOnOrAfter}"` +
      ` Recipient="${escapeXmlAttribute(recipient)}"></saml:SubjectConfirmationData></saml:SubjectConfirmation></saml:Subject>` +
      `<saml:Conditions NotBefore="${conditionsNotBefore}" NotOnOrAfter="${conditionsNotOnOrAfter}">` +
      `<saml:AudienceRestriction><saml:Audience>${escapeXmlText(audience)}</saml:Audience></saml:AudienceRestriction>` +
      `</saml:Conditions></saml:Assertion>`
    : "";

  const responseOpen =
    `<samlp:Response xmlns:samlp="${SAML_PROTOCOL_NS}"` +
    (destination === null ? "" : ` Destination="${escapeXmlAttribute(destination)}"`) +
    ` ID="${escapeXmlAttribute(responseId)}"` +
    (responseInResponseTo === null ? "" : ` InResponseTo="${escapeXmlAttribute(responseInResponseTo)}"`) +
    ` IssueInstant="${issueInstant}" Version="2.0">`;
  const responseIssuer = `<saml2:Issuer xmlns:saml2="${SAML_ASSERTION_NS}">${escapeXmlText(issuer)}</saml2:Issuer>`;
  const status = `<samlp:Status><samlp:StatusCode Value="${escapeXmlAttribute(options.status ?? SAML_STATUS_SUCCESS)}"></samlp:StatusCode></samlp:Status>`;
  const responseParts = [status, assertionXml, extraAssertion].filter((part) => part.length > 0);
  const responseUnsigned = responseOpen + [responseIssuer, ...responseParts].join(sep) + `</samlp:Response>`;
  let responseXml = responseUnsigned;
  if (signMode === "response" || signMode === "both") {
    const responseForDigest =
      responseOpen + [responseIssuer, "", ...responseParts].join(sep) + `</samlp:Response>`;
    const signature = signElement({
      unsignedXml: responseForDigest,
      referenceId: responseId,
      key,
      c14n,
      includeAssertionNamespace: false,
    });
    responseXml = responseOpen + [responseIssuer, signature, ...responseParts].join(sep) + `</samlp:Response>`;
  }
  return options.tamper ? options.tamper(responseXml) : responseXml;
}
