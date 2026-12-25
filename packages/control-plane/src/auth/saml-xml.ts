/**
 * Dependency-free XML parsing, canonicalization and XMLDSig verification for
 * the SAML 2.0 service provider.
 *
 * The parser accepts only the XML subset SAML needs: elements, attributes,
 * namespaces, text, CDATA and comments. DTDs, entity declarations and
 * processing instructions are refused or ignored so an assertion can never
 * expand an external entity. Canonicalization implements Inclusive XML
 * Canonicalization 1.0 and Exclusive XML Canonicalization 1.0 without
 * comments, which are the two algorithms SAML identity providers sign with.
 *
 * Signature verification is deliberately strict: one Reference that names the
 * exact element being verified, the enveloped-signature transform followed by
 * a canonicalization transform, SHA-256 or stronger digests and signatures,
 * and a signature that verifies against a configured IdP certificate. SHA-1
 * and unknown transforms are refused rather than guessed at.
 */

import {
  createHash,
  timingSafeEqual,
  verify as cryptoVerify,
  type KeyObject,
  type X509Certificate,
} from "node:crypto";

export const XMLDSIG_NS = "http://www.w3.org/2000/09/xmldsig#";
export const XML_NS = "http://www.w3.org/XML/1998/namespace";
export const EXC_C14N_NS = "http://www.w3.org/2001/10/xml-exc-c14n#";
export const C14N_NS = "http://www.w3.org/TR/2001/REC-xml-c14n-20010315";
export const ENVELOPED_SIGNATURE_TRANSFORM = "http://www.w3.org/2000/09/xmldsig#enveloped-signature";

const MAX_XML_BYTES = 1024 * 1024;
const MAX_XML_DEPTH = 64;
const MAX_XML_NODES = 100_000;
const XML_WHITESPACE = /[ \t\r\n]/;
const NAME_STICKY = /[A-Za-z_][A-Za-z0-9_.:-]*/y;
const NCNAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

export class XmlSecurityError extends Error {
  readonly reason: string;

  constructor(reason: string, message: string) {
    super(message);
    this.name = "XmlSecurityError";
    this.reason = reason;
  }
}

export interface XmlAttribute {
  name: string;
  prefix: string;
  localName: string;
  namespace: string;
  value: string;
}

export interface XmlNamespaceDeclaration {
  /** Empty string for the default namespace. */
  prefix: string;
  uri: string;
}

export interface XmlElement {
  type: "element";
  name: string;
  prefix: string;
  localName: string;
  namespace: string;
  attributes: XmlAttribute[];
  namespaceDeclarations: XmlNamespaceDeclaration[];
  children: XmlNode[];
  parent: XmlElement | null;
}

export interface XmlText {
  type: "text";
  value: string;
}

export type XmlNode = XmlElement | XmlText;

function normalizeLineEndings(raw: string): string {
  return raw.replace(/\r\n?/g, "\n");
}

function isXmlChar(code: number): boolean {
  return (
    code === 0x9 ||
    code === 0xa ||
    code === 0xd ||
    (code >= 0x20 && code <= 0xd7ff) ||
    (code >= 0xe000 && code <= 0xfffd) ||
    (code >= 0x10000 && code <= 0x10ffff)
  );
}

function decodeEntities(raw: string): string {
  if (!raw.includes("&")) return raw;
  let out = "";
  let index = 0;
  while (index < raw.length) {
    const amp = raw.indexOf("&", index);
    if (amp < 0) {
      out += raw.slice(index);
      break;
    }
    out += raw.slice(index, amp);
    const semi = raw.indexOf(";", amp + 1);
    if (semi < 0 || semi - amp > 16) {
      throw new XmlSecurityError("invalid_xml", "Unterminated XML entity reference");
    }
    const body = raw.slice(amp + 1, semi);
    if (body === "amp") out += "&";
    else if (body === "lt") out += "<";
    else if (body === "gt") out += ">";
    else if (body === "quot") out += '"';
    else if (body === "apos") out += "'";
    else if (body.startsWith("#x") || body.startsWith("#X")) {
      const digits = body.slice(2);
      if (!/^[0-9A-Fa-f]+$/.test(digits)) {
        throw new XmlSecurityError("invalid_xml", `Invalid character reference &${body};`);
      }
      const code = Number.parseInt(digits, 16);
      if (!isXmlChar(code)) throw new XmlSecurityError("invalid_xml", `Invalid XML character reference &${body};`);
      out += String.fromCodePoint(code);
    } else if (body.startsWith("#")) {
      const digits = body.slice(1);
      if (!/^[0-9]+$/.test(digits)) {
        throw new XmlSecurityError("invalid_xml", `Invalid character reference &${body};`);
      }
      const code = Number.parseInt(digits, 10);
      if (!isXmlChar(code)) throw new XmlSecurityError("invalid_xml", `Invalid XML character reference &${body};`);
      out += String.fromCodePoint(code);
    } else {
      throw new XmlSecurityError("invalid_xml", `Unknown XML entity reference &${body};`);
    }
    index = semi + 1;
  }
  return out;
}

function splitQName(name: string): { prefix: string; localName: string } {
  const colon = name.indexOf(":");
  if (colon < 0) {
    if (!NCNAME_PATTERN.test(name)) throw new XmlSecurityError("invalid_xml", `Invalid XML name ${name}`);
    return { prefix: "", localName: name };
  }
  if (colon === 0 || colon === name.length - 1 || name.indexOf(":", colon + 1) >= 0) {
    throw new XmlSecurityError("invalid_xml", `Invalid qualified name ${name}`);
  }
  const prefix = name.slice(0, colon);
  const localName = name.slice(colon + 1);
  if (!NCNAME_PATTERN.test(prefix) || !NCNAME_PATTERN.test(localName)) {
    throw new XmlSecurityError("invalid_xml", `Invalid qualified name ${name}`);
  }
  return { prefix, localName };
}

class XmlParser {
  private readonly input: string;
  private index = 0;
  private nodeCount = 0;
  private root: XmlElement | null = null;
  private readonly stack: XmlElement[] = [];
  private readonly namespaces: Array<Map<string, string>> = [new Map([["xml", XML_NS]])];

  constructor(input: string) {
    this.input = input;
  }

  parse(): XmlElement {
    while (this.index < this.input.length) {
      const lt = this.input.indexOf("<", this.index);
      if (lt < 0) {
        this.handleText(this.input.slice(this.index));
        this.index = this.input.length;
        break;
      }
      if (lt > this.index) {
        this.handleText(this.input.slice(this.index, lt));
        this.index = lt;
      }
      if (this.input.startsWith("<!--", this.index)) {
        this.parseComment();
      } else if (this.input.startsWith("<![CDATA[", this.index)) {
        this.parseCdata();
      } else if (this.input.startsWith("<?", this.index)) {
        this.parseProcessingInstruction();
      } else if (this.input.startsWith("</", this.index)) {
        this.parseCloseTag();
      } else if (this.input.startsWith("<!", this.index)) {
        throw new XmlSecurityError("invalid_xml", "XML declarations other than comments and CDATA are not accepted");
      } else {
        this.parseOpenTag();
      }
    }
    if (this.stack.length > 0) {
      throw new XmlSecurityError("invalid_xml", `Unclosed element <${(this.stack[this.stack.length - 1] as XmlElement).name}>`);
    }
    if (!this.root) throw new XmlSecurityError("invalid_xml", "The XML document has no root element");
    return this.root;
  }

  private countNode(): void {
    this.nodeCount += 1;
    if (this.nodeCount > MAX_XML_NODES) throw new XmlSecurityError("invalid_xml", "The XML document has too many nodes");
  }

  private skipWhitespace(): boolean {
    const start = this.index;
    while (this.index < this.input.length && XML_WHITESPACE.test(this.input[this.index] as string)) {
      this.index += 1;
    }
    return this.index > start;
  }

  private readName(): string {
    NAME_STICKY.lastIndex = this.index;
    const match = NAME_STICKY.exec(this.input);
    if (!match) throw new XmlSecurityError("invalid_xml", "Expected an XML name");
    this.index = NAME_STICKY.lastIndex;
    return match[0];
  }

  private handleText(raw: string): void {
    if (raw.length === 0) return;
    const value = decodeEntities(normalizeLineEndings(raw));
    if (this.stack.length === 0) {
      if (value.trim().length > 0) throw new XmlSecurityError("invalid_xml", "Text is not allowed outside the root element");
      return;
    }
    if (value.length === 0) return;
    const parent = this.stack[this.stack.length - 1] as XmlElement;
    parent.children.push({ type: "text", value });
    this.countNode();
  }

  private parseComment(): void {
    const end = this.input.indexOf("-->", this.index + 4);
    if (end < 0) throw new XmlSecurityError("invalid_xml", "Unterminated XML comment");
    this.index = end + 3;
  }

  private parseCdata(): void {
    const end = this.input.indexOf("]]>", this.index + 9);
    if (end < 0) throw new XmlSecurityError("invalid_xml", "Unterminated CDATA section");
    const raw = this.input.slice(this.index + 9, end);
    this.index = end + 3;
    if (this.stack.length === 0) throw new XmlSecurityError("invalid_xml", "CDATA is not allowed outside the root element");
    const value = normalizeLineEndings(raw);
    if (value.length === 0) return;
    const parent = this.stack[this.stack.length - 1] as XmlElement;
    parent.children.push({ type: "text", value });
    this.countNode();
  }

  private parseProcessingInstruction(): void {
    const end = this.input.indexOf("?>", this.index + 2);
    if (end < 0) throw new XmlSecurityError("invalid_xml", "Unterminated processing instruction");
    this.index = end + 2;
  }

  private parseCloseTag(): void {
    this.index += 2;
    const name = this.readName();
    this.skipWhitespace();
    if (this.input[this.index] !== ">") throw new XmlSecurityError("invalid_xml", "Malformed closing tag");
    this.index += 1;
    const open = this.stack.pop();
    if (!open) throw new XmlSecurityError("invalid_xml", `Unexpected closing tag </${name}>`);
    if (open.name !== name) {
      throw new XmlSecurityError("invalid_xml", `Closing tag </${name}> does not match <${open.name}>`);
    }
    this.namespaces.pop();
  }

  private parseOpenTag(): void {
    this.index += 1;
    const name = this.readName();
    const rawAttrs: Array<{ name: string; value: string }> = [];
    let selfClosing = false;
    while (true) {
      const hadWhitespace = this.skipWhitespace();
      if (this.index >= this.input.length) throw new XmlSecurityError("invalid_xml", "Unterminated start tag");
      const ch = this.input[this.index];
      if (ch === ">") {
        this.index += 1;
        break;
      }
      if (ch === "/" && this.input[this.index + 1] === ">") {
        this.index += 2;
        selfClosing = true;
        break;
      }
      if (!hadWhitespace) throw new XmlSecurityError("invalid_xml", "Attributes must be separated by whitespace");
      const attrName = this.readName();
      this.skipWhitespace();
      if (this.input[this.index] !== "=") throw new XmlSecurityError("invalid_xml", `Attribute ${attrName} has no value`);
      this.index += 1;
      this.skipWhitespace();
      const quote = this.input[this.index];
      if (quote !== '"' && quote !== "'") throw new XmlSecurityError("invalid_xml", `Attribute ${attrName} is not quoted`);
      this.index += 1;
      const end = this.input.indexOf(quote, this.index);
      if (end < 0) throw new XmlSecurityError("invalid_xml", `Attribute ${attrName} is not terminated`);
      const rawValue = this.input.slice(this.index, end);
      if (rawValue.includes("<")) throw new XmlSecurityError("invalid_xml", `Attribute ${attrName} contains "<"`);
      this.index = end + 1;
      rawAttrs.push({
        name: attrName,
        value: decodeEntities(normalizeLineEndings(rawValue).replace(/[\t\n]/g, " ")),
      });
    }

    const rawNames = new Set<string>();
    for (const attr of rawAttrs) {
      if (rawNames.has(attr.name)) throw new XmlSecurityError("invalid_xml", `Duplicate attribute ${attr.name}`);
      rawNames.add(attr.name);
    }

    const declarations: XmlNamespaceDeclaration[] = [];
    const declaredPrefixes = new Set<string>();
    for (const attr of rawAttrs) {
      let prefix: string | null = null;
      if (attr.name === "xmlns") prefix = "";
      else if (attr.name.startsWith("xmlns:")) prefix = attr.name.slice(6);
      if (prefix === null) continue;
      if (prefix === "xmlns") throw new XmlSecurityError("invalid_xml", "The xmlns prefix cannot be declared");
      if (prefix !== "" && !NCNAME_PATTERN.test(prefix)) {
        throw new XmlSecurityError("invalid_xml", `Invalid namespace prefix ${prefix}`);
      }
      if (declaredPrefixes.has(prefix)) {
        throw new XmlSecurityError("invalid_xml", `Duplicate namespace declaration for ${prefix || "the default namespace"}`);
      }
      declaredPrefixes.add(prefix);
      if (prefix === "xml") {
        if (attr.value !== XML_NS) throw new XmlSecurityError("invalid_xml", "The xml prefix must bind to the XML namespace");
        continue;
      }
      if (prefix !== "" && attr.value === "") {
        throw new XmlSecurityError("invalid_xml", `Namespace prefix ${prefix} cannot be unbound`);
      }
      declarations.push({ prefix, uri: attr.value });
    }

    const parentNamespaces = this.namespaces[this.namespaces.length - 1] as Map<string, string>;
    const namespaces = new Map(parentNamespaces);
    for (const decl of declarations) namespaces.set(decl.prefix, decl.uri);

    const { prefix, localName } = splitQName(name);
    let namespace: string;
    if (prefix === "") {
      namespace = namespaces.get("") ?? "";
    } else {
      const bound = namespaces.get(prefix);
      if (bound === undefined) throw new XmlSecurityError("invalid_xml", `Unbound namespace prefix ${prefix}`);
      namespace = bound;
    }

    const attributes: XmlAttribute[] = [];
    const expandedNames = new Set<string>();
    for (const attr of rawAttrs) {
      if (attr.name === "xmlns" || attr.name.startsWith("xmlns:")) continue;
      const q = splitQName(attr.name);
      let attrNamespace = "";
      if (q.prefix !== "") {
        const bound = namespaces.get(q.prefix);
        if (bound === undefined) throw new XmlSecurityError("invalid_xml", `Unbound namespace prefix ${q.prefix}`);
        attrNamespace = bound;
      }
      const key = `${attrNamespace}\u0000${q.localName}`;
      if (expandedNames.has(key)) throw new XmlSecurityError("invalid_xml", `Duplicate attribute ${attr.name}`);
      expandedNames.add(key);
      attributes.push({
        name: attr.name,
        prefix: q.prefix,
        localName: q.localName,
        namespace: attrNamespace,
        value: attr.value,
      });
    }

    const parent = this.stack.length > 0 ? (this.stack[this.stack.length - 1] as XmlElement) : null;
    const element: XmlElement = {
      type: "element",
      name,
      prefix,
      localName,
      namespace,
      attributes,
      namespaceDeclarations: declarations,
      children: [],
      parent,
    };
    this.countNode();
    if (parent) {
      parent.children.push(element);
    } else {
      if (this.root) throw new XmlSecurityError("invalid_xml", "The document has more than one root element");
      this.root = element;
    }
    if (!selfClosing) {
      this.stack.push(element);
      this.namespaces.push(namespaces);
      if (this.stack.length > MAX_XML_DEPTH) throw new XmlSecurityError("invalid_xml", "The XML document is nested too deeply");
    }
  }
}

export function parseXml(input: string): XmlElement {
  if (typeof input !== "string" || input.length === 0) {
    throw new XmlSecurityError("invalid_xml", "The XML document is empty");
  }
  if (Buffer.byteLength(input, "utf8") > MAX_XML_BYTES) {
    throw new XmlSecurityError("invalid_xml", "The XML document exceeds the size limit");
  }
  if (/<!DOCTYPE|<!ENTITY/i.test(input)) {
    throw new XmlSecurityError("invalid_xml", "XML documents with DTD or entity declarations are not accepted");
  }
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  return new XmlParser(text).parse();
}

export function childElements(parent: XmlElement, namespace?: string, localName?: string): XmlElement[] {
  const result: XmlElement[] = [];
  for (const child of parent.children) {
    if (child.type !== "element") continue;
    if (namespace !== undefined && child.namespace !== namespace) continue;
    if (localName !== undefined && child.localName !== localName) continue;
    result.push(child);
  }
  return result;
}

export function attributeValue(element: XmlElement, localName: string, namespace = ""): string | undefined {
  for (const attr of element.attributes) {
    if (attr.localName === localName && attr.namespace === namespace) return attr.value;
  }
  return undefined;
}

export function textContent(element: XmlElement): string {
  let out = "";
  for (const child of element.children) {
    if (child.type === "text") out += child.value;
    else out += textContent(child);
  }
  return out;
}

export function escapeXmlText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\r/g, "&#xD;");
}

export function escapeXmlAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/"/g, "&quot;")
    .replace(/\t/g, "&#x9;")
    .replace(/\n/g, "&#xA;")
    .replace(/\r/g, "&#xD;");
}

export type C14nAlgorithm = "exclusive" | "inclusive";

export interface C14nOptions {
  algorithm: C14nAlgorithm;
  /** Prefixes from an Exclusive C14N InclusiveNamespaces PrefixList; "" is the default namespace. */
  inclusivePrefixes?: string[];
  /** Element omitted from the output (the enveloped-signature transform). */
  exclude?: XmlElement | null;
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function inScopeNamespaces(element: XmlElement): Map<string, string> {
  const chain: XmlElement[] = [];
  for (let current: XmlElement | null = element; current; current = current.parent) chain.push(current);
  chain.reverse();
  const map = new Map<string, string>();
  map.set("xml", XML_NS);
  for (const node of chain) {
    for (const decl of node.namespaceDeclarations) {
      if (decl.prefix === "xml") continue;
      map.set(decl.prefix, decl.uri);
    }
  }
  return map;
}

function serializeElement(
  element: XmlElement,
  options: C14nOptions,
  rendered: Map<string, string>,
  chunks: string[],
): void {
  if (options.exclude === element) return;
  const inScope = inScopeNamespaces(element);
  const declarations: Array<{ prefix: string; uri: string }> = [];
  const nextRendered = new Map(rendered);

  if (options.algorithm === "inclusive") {
    const prefixes = [...inScope.keys()].filter((prefix) => prefix !== "xml").sort(compareCodeUnits);
    for (const prefix of prefixes) {
      const uri = inScope.get(prefix) ?? "";
      const renderedUri = rendered.get(prefix) ?? "";
      if (uri !== renderedUri) declarations.push({ prefix, uri });
      nextRendered.set(prefix, uri);
    }
  } else {
    const utilized = new Set<string>();
    if (element.prefix === "") utilized.add("");
    else utilized.add(element.prefix);
    for (const attr of element.attributes) {
      if (attr.prefix !== "" && attr.prefix !== "xml") utilized.add(attr.prefix);
    }
    for (const prefix of options.inclusivePrefixes ?? []) {
      if (prefix !== "xml") utilized.add(prefix);
    }
    const prefixes = [...utilized].sort(compareCodeUnits);
    for (const prefix of prefixes) {
      if (prefix === "xml") continue;
      const uri = inScope.get(prefix) ?? "";
      const renderedUri = rendered.get(prefix) ?? "";
      if (uri !== renderedUri) declarations.push({ prefix, uri });
      nextRendered.set(prefix, uri);
    }
  }

  const attributes = [...element.attributes].sort((left, right) => {
    const byNamespace = compareCodeUnits(left.namespace, right.namespace);
    return byNamespace !== 0 ? byNamespace : compareCodeUnits(left.localName, right.localName);
  });

  chunks.push("<", element.name);
  for (const decl of declarations) {
    if (decl.prefix === "") chunks.push(` xmlns="${escapeXmlAttribute(decl.uri)}"`);
    else chunks.push(` xmlns:${decl.prefix}="${escapeXmlAttribute(decl.uri)}"`);
  }
  for (const attr of attributes) {
    chunks.push(` ${attr.name}="${escapeXmlAttribute(attr.value)}"`);
  }
  chunks.push(">");
  for (const child of element.children) {
    if (child.type === "text") chunks.push(escapeXmlText(child.value));
    else serializeElement(child, options, nextRendered, chunks);
  }
  chunks.push("</", element.name, ">");
}

export function canonicalize(element: XmlElement, options: C14nOptions): string {
  const chunks: string[] = [];
  serializeElement(element, options, new Map(), chunks);
  return chunks.join("");
}

export function assertUniqueIds(root: XmlElement): void {
  const seen = new Set<string>();
  const walk = (element: XmlElement): void => {
    for (const attr of element.attributes) {
      if (attr.namespace === "" && attr.localName === "ID") {
        if (attr.value.length === 0) throw new XmlSecurityError("duplicate_id", "An element carries an empty ID attribute");
        if (seen.has(attr.value)) throw new XmlSecurityError("duplicate_id", `Duplicate ID attribute "${attr.value}"`);
        seen.add(attr.value);
      }
    }
    for (const child of element.children) {
      if (child.type === "element") walk(child);
    }
  };
  walk(root);
}

function singleChild(parent: XmlElement, namespace: string, localName: string, label: string): XmlElement {
  const matches = childElements(parent, namespace, localName);
  if (matches.length !== 1) {
    throw new XmlSecurityError("malformed_signature", `${label} must appear exactly once`);
  }
  return matches[0] as XmlElement;
}

export function decodeBase64Strict(value: string, label: string): Buffer {
  const clean = value.replace(/\s+/g, "");
  if (clean.length === 0 || clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) {
    throw new XmlSecurityError("malformed_signature", `${label} is not valid base64`);
  }
  const buffer = Buffer.from(clean, "base64");
  if (buffer.toString("base64") !== clean) {
    throw new XmlSecurityError("malformed_signature", `${label} is not canonical base64`);
  }
  return buffer;
}

type DigestAlgorithm = "sha256" | "sha384" | "sha512";

interface SignatureAlgorithm {
  hash: DigestAlgorithm;
  keyType: "rsa" | "ec";
}

const C14N_ALGORITHMS: Record<string, C14nAlgorithm> = {
  [EXC_C14N_NS]: "exclusive",
  [C14N_NS]: "inclusive",
};

const SIGNATURE_ALGORITHMS: Record<string, SignatureAlgorithm> = {
  "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256": { hash: "sha256", keyType: "rsa" },
  "http://www.w3.org/2001/04/xmldsig-more#rsa-sha384": { hash: "sha384", keyType: "rsa" },
  "http://www.w3.org/2001/04/xmldsig-more#rsa-sha512": { hash: "sha512", keyType: "rsa" },
  "http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256": { hash: "sha256", keyType: "ec" },
  "http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha384": { hash: "sha384", keyType: "ec" },
  "http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha512": { hash: "sha512", keyType: "ec" },
};

const DIGEST_ALGORITHMS: Record<string, DigestAlgorithm> = {
  "http://www.w3.org/2001/04/xmlenc#sha256": "sha256",
  "http://www.w3.org/2001/04/xmldsig-more#sha384": "sha384",
  "http://www.w3.org/2001/04/xmlenc#sha512": "sha512",
};

function parseC14nMethod(element: XmlElement, label: string): { algorithm: C14nAlgorithm; inclusivePrefixes: string[] } {
  const uri = attributeValue(element, "Algorithm");
  if (!uri) throw new XmlSecurityError("malformed_signature", `${label} has no Algorithm`);
  if (uri.endsWith("#WithComments")) {
    throw new XmlSecurityError("unsupported_algorithm", `${label} uses a canonicalization variant with comments, which is not accepted`);
  }
  const algorithm = C14N_ALGORITHMS[uri];
  if (!algorithm) throw new XmlSecurityError("unsupported_algorithm", `${label} uses unsupported canonicalization algorithm ${uri}`);
  const inclusivePrefixes: string[] = [];
  if (algorithm === "exclusive") {
    const inclusive = childElements(element, EXC_C14N_NS, "InclusiveNamespaces");
    if (inclusive.length > 1) {
      throw new XmlSecurityError("malformed_signature", `${label} carries several InclusiveNamespaces elements`);
    }
    if (inclusive.length === 1) {
      const list = attributeValue(inclusive[0] as XmlElement, "PrefixList") ?? "";
      for (const token of list.split(/\s+/).filter(Boolean)) {
        inclusivePrefixes.push(token === "#default" ? "" : token);
      }
    }
  }
  return { algorithm, inclusivePrefixes };
}

function parseTransforms(reference: XmlElement): { algorithm: C14nAlgorithm; inclusivePrefixes: string[] } {
  const transformsEl = singleChild(reference, XMLDSIG_NS, "Transforms", "Reference Transforms");
  const transforms = childElements(transformsEl, XMLDSIG_NS, "Transform");
  if (transforms.length !== 2) {
    throw new XmlSecurityError(
      "unsupported_algorithm",
      "A SAML signature reference must carry exactly the enveloped-signature and canonicalization transforms",
    );
  }
  const first = attributeValue(transforms[0] as XmlElement, "Algorithm");
  if (first !== ENVELOPED_SIGNATURE_TRANSFORM) {
    throw new XmlSecurityError("unsupported_algorithm", "The first reference transform must be enveloped-signature");
  }
  const second = transforms[1] as XmlElement;
  if (!attributeValue(second, "Algorithm")) {
    throw new XmlSecurityError("malformed_signature", "The canonicalization transform has no Algorithm");
  }
  return parseC14nMethod(second, "Reference canonicalization transform");
}

export interface VerifyXmlSignatureInput {
  signedElement: XmlElement;
  signature: XmlElement;
  certificates: X509Certificate[];
}

export function verifyXmlSignature(input: VerifyXmlSignatureInput): void {
  const { signedElement, signature, certificates } = input;
  if (signature.parent !== signedElement) {
    throw new XmlSecurityError("malformed_signature", "The XML signature is not a direct child of the element it signs");
  }
  if (signature.namespace !== XMLDSIG_NS || signature.localName !== "Signature") {
    throw new XmlSecurityError("malformed_signature", "The signature element is not in the XMLDSig namespace");
  }
  const signedId = attributeValue(signedElement, "ID");
  if (!signedId) throw new XmlSecurityError("malformed_signature", "The signed element has no ID attribute");
  const signedInfo = singleChild(signature, XMLDSIG_NS, "SignedInfo", "Signature SignedInfo");
  const signatureValueEl = singleChild(signature, XMLDSIG_NS, "SignatureValue", "Signature SignatureValue");
  const c14nMethodEl = singleChild(signedInfo, XMLDSIG_NS, "CanonicalizationMethod", "SignedInfo CanonicalizationMethod");
  const signatureMethodEl = singleChild(signedInfo, XMLDSIG_NS, "SignatureMethod", "SignedInfo SignatureMethod");
  const references = childElements(signedInfo, XMLDSIG_NS, "Reference");
  if (references.length !== 1) throw new XmlSecurityError("malformed_signature", "SignedInfo must carry exactly one Reference");
  const reference = references[0] as XmlElement;
  const uri = attributeValue(reference, "URI");
  if (uri !== `#${signedId}`) {
    throw new XmlSecurityError("reference_mismatch", "The XML signature does not reference the element being verified");
  }
  const referenceC14n = parseTransforms(reference);
  const digestMethodEl = singleChild(reference, XMLDSIG_NS, "DigestMethod", "Reference DigestMethod");
  const digestValueEl = singleChild(reference, XMLDSIG_NS, "DigestValue", "Reference DigestValue");
  const digestAlgUri = attributeValue(digestMethodEl, "Algorithm");
  const digestHash = digestAlgUri ? DIGEST_ALGORITHMS[digestAlgUri] : undefined;
  if (!digestHash) {
    if (digestAlgUri === "http://www.w3.org/2000/09/xmldsig#sha1") {
      throw new XmlSecurityError("unsupported_algorithm", "SHA-1 XML digests are not accepted");
    }
    throw new XmlSecurityError("unsupported_algorithm", `Unsupported digest algorithm ${digestAlgUri ?? "(missing)"}`);
  }
  const expectedDigest = decodeBase64Strict(textContent(digestValueEl), "DigestValue");
  const canonicalSigned = canonicalize(signedElement, {
    algorithm: referenceC14n.algorithm,
    inclusivePrefixes: referenceC14n.inclusivePrefixes,
    exclude: signature,
  });
  const actualDigest = createHash(digestHash).update(canonicalSigned, "utf8").digest();
  if (actualDigest.length !== expectedDigest.length || !timingSafeEqual(actualDigest, expectedDigest)) {
    throw new XmlSecurityError("digest_mismatch", "The XML signature digest does not match the signed element");
  }

  const signedInfoC14n = parseC14nMethod(c14nMethodEl, "SignedInfo CanonicalizationMethod");
  const signatureAlgUri = attributeValue(signatureMethodEl, "Algorithm");
  const signatureAlg = signatureAlgUri ? SIGNATURE_ALGORITHMS[signatureAlgUri] : undefined;
  if (!signatureAlg) {
    if (signatureAlgUri === "http://www.w3.org/2000/09/xmldsig#rsa-sha1" || signatureAlgUri === "http://www.w3.org/2000/09/xmldsig#dsa-sha1") {
      throw new XmlSecurityError("unsupported_algorithm", "SHA-1 XML signatures are not accepted");
    }
    throw new XmlSecurityError("unsupported_algorithm", `Unsupported signature algorithm ${signatureAlgUri ?? "(missing)"}`);
  }
  const canonicalSignedInfo = canonicalize(signedInfo, {
    algorithm: signedInfoC14n.algorithm,
    inclusivePrefixes: signedInfoC14n.inclusivePrefixes,
  });
  const signatureBytes = decodeBase64Strict(textContent(signatureValueEl), "SignatureValue");
  const data = Buffer.from(canonicalSignedInfo, "utf8");
  let verified = false;
  for (const certificate of certificates) {
    try {
      const key: KeyObject = certificate.publicKey;
      if (signatureAlg.keyType === "rsa") {
        if (key.asymmetricKeyType !== "rsa" && key.asymmetricKeyType !== "rsa-pss") continue;
        verified = cryptoVerify(signatureAlg.hash, data, key, signatureBytes);
      } else {
        if (key.asymmetricKeyType !== "ec") continue;
        verified = cryptoVerify(signatureAlg.hash, data, { key, dsaEncoding: "ieee-p1363" }, signatureBytes);
      }
    } catch {
      verified = false;
    }
    if (verified) break;
  }
  if (!verified) {
    throw new XmlSecurityError("signature_invalid", "The XML signature does not verify against the configured IdP certificate");
  }
}


