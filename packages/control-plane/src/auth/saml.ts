/**
 * SAML 2.0 Web Browser SSO: AuthnRequest and SP metadata builders plus
 * assertion validation.
 *
 * The ACS validates a signed Response or Assertion before trusting any claim:
 * XML signature against the configured IdP certificate, Response status and
 * issuer, Conditions (NotBefore, NotOnOrAfter, AudienceRestriction),
 * SubjectConfirmationData (bearer method, Recipient, InResponseTo,
 * NotOnOrAfter), and a single-use assertion ID claimed by the route. Attribute
 * values are then mapped to a control-plane profile and group list.
 */

import type { X509Certificate } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { ApiError } from "../http/errors.ts";
import type { IdpMetadata, SamlConfig } from "./saml-config.ts";
import {
  SAML_ASSERTION_NS,
  SAML_BEARER_METHOD,
  SAML_BINDING_POST,
  SAML_CLOCK_SKEW_SECONDS,
  SAML_METADATA_NS,
  SAML_NAMEID_EMAIL,
  SAML_PROTOCOL_NS,
  SAML_STATUS_SUCCESS,
} from "./saml-constants.ts";
import {
  XMLDSIG_NS,
  XmlSecurityError,
  assertUniqueIds,
  attributeValue,
  childElements,
  escapeXmlAttribute,
  escapeXmlText,
  parseXml,
  textContent,
  verifyXmlSignature,
  type XmlElement,
} from "./saml-xml.ts";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SAML_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_ASSERTION_ID_LENGTH = 256;
const MAX_NAME_ID_LENGTH = 255;
const MAX_DISPLAY_NAME_LENGTH = 120;
const EMAIL_ATTRIBUTE_CANDIDATES = [
  "email",
  "mail",
  "emailAddress",
  "urn:oid:0.9.2342.19200300.100.1.3",
  "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress",
];
const NAME_ATTRIBUTE_CANDIDATES = [
  "displayName",
  "name",
  "cn",
  "urn:oid:2.16.840.1.113730.3.1.241",
  "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name",
];

export function buildAuthnRequestXml(input: {
  id: string;
  issueInstant: string;
  destination: string;
  acsUrl: string;
  entityId: string;
}): string {
  return (
    `<samlp:AuthnRequest xmlns:samlp="${SAML_PROTOCOL_NS}" xmlns:saml="${SAML_ASSERTION_NS}"` +
    ` ID="${escapeXmlAttribute(input.id)}" Version="2.0"` +
    ` IssueInstant="${escapeXmlAttribute(input.issueInstant)}"` +
    ` Destination="${escapeXmlAttribute(input.destination)}"` +
    ` ProtocolBinding="${SAML_BINDING_POST}"` +
    ` AssertionConsumerServiceURL="${escapeXmlAttribute(input.acsUrl)}"` +
    ` EntityID="${escapeXmlAttribute(input.entityId)}">` +
    `<saml:Issuer>${escapeXmlText(input.entityId)}</saml:Issuer>` +
    `<samlp:NameIDPolicy Format="${SAML_NAMEID_EMAIL}" AllowCreate="true"/>` +
    `</samlp:AuthnRequest>`
  );
}

/** HTTP-Redirect binding: DEFLATE (RFC 1951) then base64. */
export function encodeAuthnRequest(xml: string): string {
  return deflateRawSync(Buffer.from(xml, "utf8")).toString("base64");
}

export function buildSamlRedirectUrl(input: { ssoUrl: string; requestXml: string; relayState: string }): string {
  const url = new URL(input.ssoUrl);
  url.searchParams.set("SAMLRequest", encodeAuthnRequest(input.requestXml));
  url.searchParams.set("RelayState", input.relayState);
  return url.toString();
}

export function buildSpMetadataXml(input: { entityId: string; acsUrl: string }): string {
  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<md:EntityDescriptor xmlns:md="${SAML_METADATA_NS}" entityID="${escapeXmlAttribute(input.entityId)}">` +
    `<md:SPSSODescriptor AuthnRequestsSigned="false" WantAssertionsSigned="false"` +
    ` protocolSupportEnumeration="${SAML_PROTOCOL_NS}">` +
    `<md:NameIDFormat>${SAML_NAMEID_EMAIL}</md:NameIDFormat>` +
    `<md:AssertionConsumerService Binding="${SAML_BINDING_POST}"` +
    ` Location="${escapeXmlAttribute(input.acsUrl)}" index="0" isDefault="true"/>` +
    `</md:SPSSODescriptor>` +
    `</md:EntityDescriptor>`
  );
}

function assertionInvalid(reason: string, message: string): ApiError {
  return new ApiError(401, "saml_assertion_invalid", message, { reason });
}

function responseInvalid(reason: string, message: string): ApiError {
  return new ApiError(400, "saml_response_invalid", message, { reason });
}

function parseSamlTimestamp(
  value: string | undefined,
  label: string,
  error: (reason: string, message: string) => ApiError,
  malformedReason: string,
): number {
  if (!value || !SAML_TIME_PATTERN.test(value)) {
    throw error(malformedReason, `${label} is not a valid SAML timestamp`);
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw error(malformedReason, `${label} is not a valid SAML timestamp`);
  return parsed;
}

function singleAssertionChild(
  parent: XmlElement,
  localName: string,
  error: (reason: string, message: string) => ApiError,
): XmlElement {
  const matches = childElements(parent, SAML_ASSERTION_NS, localName);
  if (matches.length !== 1) {
    throw error("malformed_assertion", `The SAML assertion must carry exactly one ${localName}`);
  }
  return matches[0] as XmlElement;
}

function attributeValues(attributes: Record<string, string[]>, name: string | null): string[] {
  if (!name) return [];
  const direct = attributes[name];
  if (direct) return direct;
  const lower = name.toLowerCase();
  for (const [key, values] of Object.entries(attributes)) {
    if (key.toLowerCase() === lower) return values;
  }
  return [];
}

function firstAttributeValue(attributes: Record<string, string[]>, candidates: string[]): string {
  for (const candidate of candidates) {
    const found = attributeValues(attributes, candidate).find((value) => value.trim().length > 0);
    if (found) return found.trim();
  }
  return "";
}

function readAttributes(assertion: XmlElement): Record<string, string[]> {
  const attributes: Record<string, string[]> = {};
  for (const statement of childElements(assertion, SAML_ASSERTION_NS, "AttributeStatement")) {
    for (const attribute of childElements(statement, SAML_ASSERTION_NS, "Attribute")) {
      const name = attributeValue(attribute, "Name")?.trim();
      const friendlyName = attributeValue(attribute, "FriendlyName")?.trim();
      if (!name && !friendlyName) continue;
      const values: string[] = [];
      for (const valueElement of childElements(attribute, SAML_ASSERTION_NS, "AttributeValue")) {
        const value = textContent(valueElement).trim();
        if (value.length > 0) values.push(value);
      }
      for (const key of [name, friendlyName]) {
        if (!key) continue;
        const existing = attributes[key];
        if (existing) {
          for (const value of values) if (!existing.includes(value)) existing.push(value);
        } else {
          attributes[key] = [...values];
        }
      }
    }
  }
  return attributes;
}

export interface ValidatedSamlAssertion {
  assertionId: string;
  issuer: string;
  nameId: string;
  email: string;
  displayName: string;
  groups: string[];
  expiresAt: string;
  sessionIndex: string | null;
  attributes: Record<string, string[]>;
}

export interface ValidateSamlResponseInput {
  xml: string;
  config: SamlConfig;
  metadata: IdpMetadata;
  certificates: X509Certificate[];
  requestId: string;
  nowMs: number;
}

export function validateSamlResponse(input: ValidateSamlResponseInput): ValidatedSamlAssertion {
  const { config, metadata, certificates, requestId, nowMs } = input;
  if (!config.entityId || !config.acsUrl) {
    throw new ApiError(404, "not_found", "The SAML provider is not configured on this deployment");
  }
  const skewMs = SAML_CLOCK_SKEW_SECONDS * 1000;

  let response: XmlElement;
  try {
    response = parseXml(input.xml);
  } catch (error) {
    if (error instanceof XmlSecurityError) throw responseInvalid("malformed_xml", error.message);
    throw error;
  }
  if (response.namespace !== SAML_PROTOCOL_NS || response.localName !== "Response") {
    throw responseInvalid("not_a_response", "The SAML payload is not a SAML 2.0 Response");
  }
  try {
    assertUniqueIds(response);
  } catch (error) {
    if (error instanceof XmlSecurityError) throw assertionInvalid(error.reason, error.message);
    throw error;
  }

  if (attributeValue(response, "Version") !== "2.0") {
    throw responseInvalid("malformed_response", "The SAML Response Version must be 2.0");
  }
  const responseIssueInstant = attributeValue(response, "IssueInstant");
  if (!responseIssueInstant) throw responseInvalid("malformed_response", "The SAML Response has no IssueInstant");
  const responseIssuedMs = parseSamlTimestamp(
    responseIssueInstant,
    "Response IssueInstant",
    responseInvalid,
    "malformed_response",
  );
  if (responseIssuedMs > nowMs + skewMs) {
    throw responseInvalid("issue_instant_in_future", "The SAML Response was issued in the future");
  }

  const status = childElements(response, SAML_PROTOCOL_NS, "Status");
  if (status.length !== 1) throw responseInvalid("malformed_response", "The SAML Response must carry exactly one Status");
  const statusCode = childElements(status[0] as XmlElement, SAML_PROTOCOL_NS, "StatusCode");
  if (statusCode.length !== 1) {
    throw responseInvalid("malformed_response", "The SAML Response Status must carry exactly one StatusCode");
  }
  const statusValue = attributeValue(statusCode[0] as XmlElement, "Value");
  if (statusValue !== SAML_STATUS_SUCCESS) {
    throw responseInvalid("status_not_success", `The IdP returned SAML status ${statusValue ?? "(missing)"}`);
  }

  const assertions = childElements(response, SAML_ASSERTION_NS, "Assertion");
  if (assertions.length === 0) throw responseInvalid("no_assertion", "The SAML Response carries no Assertion");
  if (assertions.length > 1) throw responseInvalid("multiple_assertions", "The SAML Response carries more than one Assertion");
  const assertion = assertions[0] as XmlElement;

  const responseSignatures = childElements(response, XMLDSIG_NS, "Signature");
  const assertionSignatures = childElements(assertion, XMLDSIG_NS, "Signature");
  if (responseSignatures.length === 0 && assertionSignatures.length === 0) {
    throw assertionInvalid("unsigned", "The SAML assertion is not signed");
  }
  try {
    for (const signature of responseSignatures) {
      verifyXmlSignature({ signedElement: response, signature, certificates });
    }
    for (const signature of assertionSignatures) {
      verifyXmlSignature({ signedElement: assertion, signature, certificates });
    }
  } catch (error) {
    if (error instanceof XmlSecurityError) throw assertionInvalid(error.reason, error.message);
    throw error;
  }

  const responseIssuer = childElements(response, SAML_ASSERTION_NS, "Issuer");
  if (responseIssuer.length !== 1) {
    throw responseInvalid("malformed_response", "The SAML Response must carry exactly one Issuer");
  }
  if (textContent(responseIssuer[0] as XmlElement).trim() !== metadata.entityId) {
    throw assertionInvalid("issuer_mismatch", "The SAML Response issuer does not match the configured IdP");
  }
  const responseDestination = attributeValue(response, "Destination");
  if (responseDestination !== undefined && responseDestination !== config.acsUrl) {
    throw assertionInvalid("destination_mismatch", "The SAML Response destination does not match this ACS URL");
  }
  const responseInResponseTo = attributeValue(response, "InResponseTo");
  if (responseInResponseTo !== undefined && responseInResponseTo !== requestId) {
    throw assertionInvalid("in_response_to_mismatch", "The SAML Response does not answer this sign-in request");
  }

  const assertionId = attributeValue(assertion, "ID")?.trim();
  if (
    !assertionId ||
    assertionId.length > MAX_ASSERTION_ID_LENGTH ||
    !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(assertionId)
  ) {
    throw assertionInvalid("malformed_assertion", "The SAML Assertion has no usable ID");
  }
  if (attributeValue(assertion, "Version") !== "2.0") {
    throw assertionInvalid("malformed_assertion", "The SAML Assertion Version must be 2.0");
  }
  const assertionIssueInstant = attributeValue(assertion, "IssueInstant");
  if (!assertionIssueInstant) throw assertionInvalid("malformed_assertion", "The SAML Assertion has no IssueInstant");
  const assertionIssuedMs = parseSamlTimestamp(
    assertionIssueInstant,
    "Assertion IssueInstant",
    assertionInvalid,
    "malformed_assertion",
  );
  if (assertionIssuedMs > nowMs + skewMs) {
    throw assertionInvalid("issue_instant_in_future", "The SAML Assertion was issued in the future");
  }

  const assertionIssuer = singleAssertionChild(assertion, "Issuer", assertionInvalid);
  if (textContent(assertionIssuer).trim() !== metadata.entityId) {
    throw assertionInvalid("issuer_mismatch", "The SAML Assertion issuer does not match the configured IdP");
  }

  const subject = singleAssertionChild(assertion, "Subject", assertionInvalid);
  const nameIdElement = singleAssertionChild(subject, "NameID", assertionInvalid);
  const nameId = textContent(nameIdElement).trim();
  if (nameId.length === 0 || nameId.length > MAX_NAME_ID_LENGTH) {
    throw assertionInvalid("subject_missing", "The SAML Assertion has no usable NameID");
  }

  const bearerConfirmations = childElements(subject, SAML_ASSERTION_NS, "SubjectConfirmation").filter(
    (confirmation) => attributeValue(confirmation, "Method") === SAML_BEARER_METHOD,
  );
  if (bearerConfirmations.length === 0) {
    throw assertionInvalid("subject_confirmation_missing", "The SAML Assertion carries no bearer SubjectConfirmation");
  }
  let confirmationError: ApiError | null = null;
  let confirmationExpiryMs: number | null = null;
  for (const confirmation of bearerConfirmations) {
    try {
      const data = singleAssertionChild(confirmation, "SubjectConfirmationData", assertionInvalid);
      const inResponseTo = attributeValue(data, "InResponseTo");
      if (!inResponseTo) throw assertionInvalid("in_response_to_missing", "The SAML Assertion has no InResponseTo");
      if (inResponseTo !== requestId) {
        throw assertionInvalid("in_response_to_mismatch", "The SAML Assertion does not answer this sign-in request");
      }
      const recipient = attributeValue(data, "Recipient");
      if (!recipient) throw assertionInvalid("recipient_missing", "The SAML Assertion has no Recipient");
      if (recipient !== config.acsUrl) {
        throw assertionInvalid("recipient_mismatch", "The SAML Assertion recipient does not match this ACS URL");
      }
      const notOnOrAfter = parseSamlTimestamp(
        attributeValue(data, "NotOnOrAfter"),
        "SubjectConfirmationData NotOnOrAfter",
        assertionInvalid,
        "malformed_assertion",
      );
      if (nowMs >= notOnOrAfter + skewMs) throw assertionInvalid("expired", "The SAML Assertion has expired");
      const notBeforeRaw = attributeValue(data, "NotBefore");
      if (notBeforeRaw !== undefined) {
        const notBefore = parseSamlTimestamp(
          notBeforeRaw,
          "SubjectConfirmationData NotBefore",
          assertionInvalid,
          "malformed_assertion",
        );
        if (nowMs + skewMs < notBefore) throw assertionInvalid("not_yet_valid", "The SAML Assertion is not valid yet");
      }
      confirmationExpiryMs = notOnOrAfter;
      confirmationError = null;
      break;
    } catch (error) {
      if (error instanceof ApiError) {
        if (!confirmationError) confirmationError = error;
        continue;
      }
      throw error;
    }
  }
  if (confirmationExpiryMs === null) {
    throw confirmationError ?? assertionInvalid("subject_confirmation_invalid", "The SAML Assertion has no valid bearer SubjectConfirmation");
  }

  const conditions = singleAssertionChild(assertion, "Conditions", assertionInvalid);
  const notBeforeRaw = attributeValue(conditions, "NotBefore");
  if (notBeforeRaw !== undefined) {
    const notBefore = parseSamlTimestamp(notBeforeRaw, "Conditions NotBefore", assertionInvalid, "malformed_assertion");
    if (nowMs + skewMs < notBefore) throw assertionInvalid("not_yet_valid", "The SAML Assertion is not valid yet");
  }
  const conditionsNotOnOrAfterRaw = attributeValue(conditions, "NotOnOrAfter");
  let conditionsExpiryMs: number | null = null;
  if (conditionsNotOnOrAfterRaw !== undefined) {
    conditionsExpiryMs = parseSamlTimestamp(
      conditionsNotOnOrAfterRaw,
      "Conditions NotOnOrAfter",
      assertionInvalid,
      "malformed_assertion",
    );
    if (nowMs >= conditionsExpiryMs + skewMs) throw assertionInvalid("expired", "The SAML Assertion has expired");
  }
  const restrictions = childElements(conditions, SAML_ASSERTION_NS, "AudienceRestriction");
  if (restrictions.length === 0) {
    throw assertionInvalid("audience_missing", "The SAML Assertion carries no AudienceRestriction");
  }
  for (const restriction of restrictions) {
    const audiences = childElements(restriction, SAML_ASSERTION_NS, "Audience").map((element) => textContent(element).trim());
    if (!audiences.includes(config.entityId)) {
      throw assertionInvalid("audience_mismatch", "The SAML Assertion audience does not include this service provider");
    }
  }
  const expiresAtMs = Math.max(confirmationExpiryMs, conditionsExpiryMs ?? confirmationExpiryMs) + skewMs;

  const authnStatements = childElements(assertion, SAML_ASSERTION_NS, "AuthnStatement");
  const sessionIndex = authnStatements.length > 0 ? attributeValue(authnStatements[0] as XmlElement, "SessionIndex") ?? null : null;

  const attributes = readAttributes(assertion);
  let emailRaw = "";
  if (config.emailAttribute) {
    emailRaw = firstAttributeValue(attributes, [config.emailAttribute]);
  } else {
    emailRaw = firstAttributeValue(attributes, EMAIL_ATTRIBUTE_CANDIDATES);
    if (!emailRaw && nameId.includes("@")) emailRaw = nameId;
  }
  const email = emailRaw.trim().toLowerCase();
  if (email.length === 0 || email.length > 254 || !EMAIL_PATTERN.test(email)) {
    throw new ApiError(403, "saml_email_missing", "The SAML assertion carries no usable email address");
  }

  let displayName = "";
  if (config.nameAttribute) {
    displayName = firstAttributeValue(attributes, [config.nameAttribute]);
  } else {
    displayName = firstAttributeValue(attributes, NAME_ATTRIBUTE_CANDIDATES);
  }
  if (!displayName) displayName = email.slice(0, email.indexOf("@"));
  displayName = displayName.slice(0, MAX_DISPLAY_NAME_LENGTH);

  const groups: string[] = [];
  for (const value of attributeValues(attributes, config.groupAttribute)) {
    for (const part of value.split(/[\s,]+/)) {
      const group = part.trim();
      if (group.length > 0 && !groups.includes(group)) groups.push(group);
    }
  }

  return {
    assertionId,
    issuer: metadata.entityId,
    nameId,
    email,
    displayName,
    groups,
    expiresAt: new Date(expiresAtMs).toISOString(),
    sessionIndex,
    attributes,
  };
}
