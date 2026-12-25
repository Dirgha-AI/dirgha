/**
 * SAML 2.0 service-provider configuration, IdP metadata parsing and the
 * metadata/certificate provider.
 *
 * The SP is enabled only when every trust input is present: the SP entity id,
 * the ACS URL, and either an IdP metadata URL or inline metadata XML. The IdP
 * signing certificate comes from `SAML_IDP_CERTIFICATE` when set, otherwise
 * from the metadata's signing KeyDescriptor. A malformed certificate or URL is
 * a configuration error and disables the provider rather than guessing.
 */

import { X509Certificate } from "node:crypto";
import type { Role } from "../types.ts";
import { ApiError } from "../http/errors.ts";
import { OIDC_DEFAULT_ROLE, parseRoleMap } from "./oidc-config.ts";
import { isAcceptableEndpoint } from "./oidc-discovery.ts";
import {
  SAML_BINDING_REDIRECT,
  SAML_METADATA_NS,
  SAML_PROTOCOL_NS,
} from "./saml-constants.ts";
import { XMLDSIG_NS, attributeValue, childElements, parseXml, textContent, type XmlElement } from "./saml-xml.ts";

export const SAML_DEFAULT_GROUP_ATTRIBUTE = "groups";
export const SAML_DEFAULT_METADATA_TTL_SECONDS = 300;
const METADATA_FETCH_TIMEOUT_MS = 10_000;
const METADATA_STALE_GRACE_MS = 60 * 60 * 1000;
const MAX_METADATA_BYTES = 1024 * 1024;
const MAX_ENTITY_ID_LENGTH = 1024;

export interface SamlConfig {
  /** IdP metadata URL; null when inline XML is used or the provider is unconfigured. */
  idpMetadataUrl: string | null;
  /** Inline IdP metadata XML; takes precedence over the URL when both are set. */
  idpMetadataXml: string | null;
  /** Service-provider entity id. */
  entityId: string | null;
  /** Service-provider Assertion Consumer Service URL. */
  acsUrl: string | null;
  /** IdP signing certificates as PEM; null means "take the signing certs from metadata". */
  idpCertificates: string[] | null;
  groupAttribute: string;
  emailAttribute: string | null;
  nameAttribute: string | null;
  roleMap: Record<string, Role>;
  defaultRole: Role;
  requiredGroups: string[];
  workspaceSlug: string | null;
  metadataTtlSeconds: number;
  roleMapWarning: string | null;
  /** Non-null when a SAML setting was present but unusable; the provider then stays disabled. */
  configError: string | null;
}

export interface IdpMetadata {
  entityId: string;
  ssoUrl: string;
  signingCertificates: string[];
}

function trimmed(value: string | undefined): string | null {
  const candidate = value?.trim();
  return candidate ? candidate : null;
}

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : fallback;
}

function pemFromBase64Der(base64: string): string {
  const clean = base64.replace(/\s+/g, "");
  if (clean.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) {
    throw new Error("not base64");
  }
  const lines = clean.match(/.{1,64}/g) ?? [];
  return `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----`;
}

/** Accept one or more PEM certificates, or comma-separated base64 DER certificates. */
export function normalizeCertificates(raw: string): string[] {
  const pemBlocks = raw.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
  if (pemBlocks && pemBlocks.length > 0) return pemBlocks.map((block) => block.trim());
  const parts = raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) throw new Error("empty certificate");
  return parts.map(pemFromBase64Der);
}

function validateCertificates(pems: string[]): void {
  for (const pem of pems) {
    new X509Certificate(pem);
  }
}

export function samlEnabled(config: SamlConfig): boolean {
  return (
    config.configError === null &&
    config.entityId !== null &&
    config.acsUrl !== null &&
    (config.idpMetadataUrl !== null || config.idpMetadataXml !== null)
  );
}

export function loadSamlConfig(env: NodeJS.ProcessEnv = process.env): SamlConfig {
  const { roleMap, warning } = parseRoleMap(env.SAML_ROLE_MAP, "SAML_ROLE_MAP");
  const requestedDefault = trimmed(env.SAML_DEFAULT_ROLE) as Role | null;
  const defaultRole =
    requestedDefault && (["approver", "viewer"] as string[]).includes(requestedDefault)
      ? requestedDefault
      : OIDC_DEFAULT_ROLE;
  const clamped =
    requestedDefault !== null && requestedDefault !== defaultRole
      ? `SAML_DEFAULT_ROLE="${requestedDefault}" is not allowed (choose approver or viewer); using "${defaultRole}"`
      : null;

  const entityId = trimmed(env.SAML_ENTITY_ID);
  const acsUrl = trimmed(env.SAML_ACS_URL);
  const idpMetadataUrl = trimmed(env.SAML_IDP_METADATA_URL);
  const idpMetadataXml = trimmed(env.SAML_IDP_METADATA_XML);

  let configError: string | null = null;
  const fail = (message: string): void => {
    if (configError === null) configError = message;
  };

  if (entityId !== null && (entityId.length > MAX_ENTITY_ID_LENGTH || /\s/.test(entityId))) {
    fail("SAML_ENTITY_ID must be a single URI without whitespace");
  }
  if (acsUrl !== null && !isAcceptableEndpoint(acsUrl)) {
    fail("SAML_ACS_URL must be an https URL (or loopback http for local development)");
  }
  if (idpMetadataUrl !== null && !isAcceptableEndpoint(idpMetadataUrl)) {
    fail("SAML_IDP_METADATA_URL must be an https URL (or loopback http for local development)");
  }
  if (idpMetadataXml !== null && Buffer.byteLength(idpMetadataXml, "utf8") > MAX_METADATA_BYTES) {
    fail("SAML_IDP_METADATA_XML exceeds the 1 MiB metadata limit");
  }

  let idpCertificates: string[] | null = null;
  const rawCertificate = trimmed(env.SAML_IDP_CERTIFICATE);
  if (rawCertificate !== null) {
    try {
      const pems = normalizeCertificates(rawCertificate);
      validateCertificates(pems);
      idpCertificates = pems;
    } catch {
      fail("SAML_IDP_CERTIFICATE is not a valid X.509 certificate");
    }
  }

  return {
    idpMetadataUrl,
    idpMetadataXml,
    entityId,
    acsUrl,
    idpCertificates,
    groupAttribute: trimmed(env.SAML_GROUP_ATTRIBUTE) ?? SAML_DEFAULT_GROUP_ATTRIBUTE,
    emailAttribute: trimmed(env.SAML_EMAIL_ATTRIBUTE),
    nameAttribute: trimmed(env.SAML_NAME_ATTRIBUTE),
    roleMap,
    defaultRole,
    requiredGroups:
      trimmed(env.SAML_REQUIRED_GROUPS)
        ?.split(",")
        .map((group) => group.trim())
        .filter(Boolean) ?? [],
    workspaceSlug: trimmed(env.SAML_WORKSPACE),
    metadataTtlSeconds: positiveInt(env.SAML_METADATA_TTL_SECONDS, SAML_DEFAULT_METADATA_TTL_SECONDS),
    roleMapWarning: [warning, clamped].filter((item): item is string => item !== null).join("; ") || null,
    configError,
  };
}

function metadataError(message: string): ApiError {
  return new ApiError(502, "saml_provider_unavailable", message);
}

function certificatePemsFromMetadata(idpDescriptor: XmlElement): string[] {
  const certificates: string[] = [];
  for (const descriptor of childElements(idpDescriptor, SAML_METADATA_NS, "KeyDescriptor")) {
    const use = attributeValue(descriptor, "use");
    if (use !== undefined && use !== "signing") continue;
    for (const keyInfo of childElements(descriptor, XMLDSIG_NS, "KeyInfo")) {
      for (const x509Data of childElements(keyInfo, XMLDSIG_NS, "X509Data")) {
        for (const certElement of childElements(x509Data, XMLDSIG_NS, "X509Certificate")) {
          const raw = textContent(certElement).trim();
          if (!raw) continue;
          try {
            const pem = pemFromBase64Der(raw);
            new X509Certificate(pem);
            if (!certificates.includes(pem)) certificates.push(pem);
          } catch {
            // An unusable certificate in metadata is ignored; the provider
            // still fails closed when no usable signing certificate remains.
          }
        }
      }
    }
  }
  return certificates;
}

export function parseIdpMetadata(xml: string): IdpMetadata {
  let root;
  try {
    root = parseXml(xml);
  } catch (error) {
    throw metadataError(`The IdP metadata is not valid XML: ${error instanceof Error ? error.message : String(error)}`);
  }

  let entity: XmlElement | undefined;
  if (root.namespace === SAML_METADATA_NS && root.localName === "EntityDescriptor") {
    entity = root;
  } else if (root.namespace === SAML_METADATA_NS && root.localName === "EntitiesDescriptor") {
    const entities = childElements(root, SAML_METADATA_NS, "EntityDescriptor");
    if (entities.length !== 1) {
      throw metadataError("The IdP metadata must describe exactly one EntityDescriptor");
    }
    entity = entities[0];
  } else {
    throw metadataError("The IdP metadata is not a SAML 2.0 EntityDescriptor");
  }
  if (!entity) throw metadataError("The IdP metadata carries no EntityDescriptor");

  const entityId = attributeValue(entity, "entityID")?.trim();
  if (!entityId) throw metadataError("The IdP metadata EntityDescriptor has no entityID");

  const descriptors = childElements(entity, SAML_METADATA_NS, "IDPSSODescriptor");
  if (descriptors.length !== 1) {
    throw metadataError("The IdP metadata must carry exactly one IDPSSODescriptor");
  }
  const idpDescriptor = descriptors[0] as XmlElement;
  const protocols = (attributeValue(idpDescriptor, "protocolSupportEnumeration") ?? "").split(/\s+/).filter(Boolean);
  if (!protocols.includes(SAML_PROTOCOL_NS)) {
    throw metadataError("The IdP metadata IDPSSODescriptor does not support SAML 2.0");
  }

  const ssoServices = childElements(idpDescriptor, SAML_METADATA_NS, "SingleSignOnService");
  const redirectService = ssoServices.find((service) => attributeValue(service, "Binding") === SAML_BINDING_REDIRECT);
  if (!redirectService) {
    throw metadataError("The IdP metadata advertises no HTTP-Redirect SingleSignOnService");
  }
  const ssoUrl = attributeValue(redirectService, "Location")?.trim();
  if (!ssoUrl || !isAcceptableEndpoint(ssoUrl)) {
    throw metadataError("The IdP metadata SingleSignOnService Location is not an https or loopback URL");
  }

  return {
    entityId,
    ssoUrl,
    signingCertificates: certificatePemsFromMetadata(idpDescriptor),
  };
}

async function fetchMetadataXml(url: string): Promise<string> {
  if (!isAcceptableEndpoint(url)) {
    throw metadataError("SAML_IDP_METADATA_URL is not an https or loopback URL");
  }
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { accept: "application/samlmetadata+xml, application/xml, text/xml" },
      redirect: "manual",
      signal: AbortSignal.timeout(METADATA_FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    const reason = error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network_error";
    throw metadataError(`The SAML IdP metadata endpoint is unreachable (${reason})`);
  }
  if (response.status >= 300 && response.status < 400) {
    throw metadataError("The SAML IdP metadata endpoint redirected; redirects are not followed");
  }
  const text = await response.text();
  if (!response.ok) throw metadataError(`The SAML IdP metadata endpoint returned HTTP ${response.status}`);
  if (Buffer.byteLength(text, "utf8") > MAX_METADATA_BYTES) {
    throw metadataError("The SAML IdP metadata exceeds the 1 MiB metadata limit");
  }
  return text;
}

function parseCertificates(pems: string[]): X509Certificate[] {
  try {
    return pems.map((pem) => new X509Certificate(pem));
  } catch {
    throw metadataError("The configured IdP signing certificate is not a valid X.509 certificate");
  }
}

export class SamlProvider {
  readonly config: SamlConfig;
  private metadataCache: { value: IdpMetadata; fetchedAtMs: number } | null = null;
  private metadataInflight: Promise<IdpMetadata> | null = null;
  private inlineMetadata: IdpMetadata | null = null;

  constructor(config: SamlConfig) {
    this.config = config;
  }

  get enabled(): boolean {
    return samlEnabled(this.config);
  }

  private requireEnabled(): void {
    if (!this.enabled) {
      throw new ApiError(404, "not_found", "The SAML provider is not configured on this deployment");
    }
  }

  async metadata(nowMs: number): Promise<IdpMetadata> {
    this.requireEnabled();
    if (this.config.idpMetadataXml) {
      if (!this.inlineMetadata) this.inlineMetadata = parseIdpMetadata(this.config.idpMetadataXml);
      return this.inlineMetadata;
    }
    const url = this.config.idpMetadataUrl;
    if (!url) throw metadataError("No SAML IdP metadata is configured");
    const cached = this.metadataCache;
    if (cached && nowMs - cached.fetchedAtMs < this.config.metadataTtlSeconds * 1000) return cached.value;
    if (this.metadataInflight) return this.metadataInflight;

    const pending = (async () => {
      try {
        const parsed = parseIdpMetadata(await fetchMetadataXml(url));
        this.metadataCache = { value: parsed, fetchedAtMs: nowMs };
        return parsed;
      } catch (error) {
        if (cached && nowMs - cached.fetchedAtMs < METADATA_STALE_GRACE_MS) {
          console.error(`[saml] serving stale IdP metadata: ${error instanceof Error ? error.message : String(error)}`);
          return cached.value;
        }
        if (error instanceof ApiError) throw error;
        throw metadataError(error instanceof Error ? error.message : String(error));
      } finally {
        this.metadataInflight = null;
      }
    })();
    this.metadataInflight = pending;
    return pending;
  }

  async certificates(nowMs: number): Promise<X509Certificate[]> {
    this.requireEnabled();
    if (this.config.idpCertificates && this.config.idpCertificates.length > 0) {
      return parseCertificates(this.config.idpCertificates);
    }
    const metadata = await this.metadata(nowMs);
    if (metadata.signingCertificates.length === 0) {
      throw metadataError("The IdP metadata carries no signing certificate and SAML_IDP_CERTIFICATE is unset");
    }
    return parseCertificates(metadata.signingCertificates);
  }
}
