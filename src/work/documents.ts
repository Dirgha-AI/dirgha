/**
 * work/documents.ts — local-first project documents, nested pages and sharing.
 *
 * Documents deliberately belong to the local work workspace, not to a remote
 * tracker. Sharing writes a portable JSON file; it never claims to publish a
 * URL or synchronize a remote service. Markdown and directory imports provide
 * an offline, provenance-preserving hand-off for agents.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdir, open, readFile, readdir, rename, rm, stat as statFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { createLocalProvider, localWorkFilePath } from './local-provider.js';
import { WorkItemError, type WorkItem, type WorkItemProvider } from './types.js';

type WorkItemPriority = NonNullable<WorkItem['priority']>;

export const WORK_DOCUMENT_TYPES = ['spec', 'prd', 'note', 'decision'] as const;
export type WorkDocumentType = (typeof WORK_DOCUMENT_TYPES)[number];
export const WORK_DOCUMENT_BUNDLE_SCHEMA = 'dirgha.work-documents.v1' as const;
export const WORK_DOCUMENT_STORE_VERSION = 1 as const;
// Leave room for the counter's successor; another create must fail, not write an unsafe ID.
const LAST_DOCUMENT_ID = Number.MAX_SAFE_INTEGER - 1;

export interface WorkDocumentSource {
  kind: 'local' | 'agent' | 'bundle';
  /** User-supplied/agent-session provenance, never an instruction to execute. */
  agent?: string;
  /** A relative origin hint. This is not used when reading a shared bundle. */
  path?: string;
}

export interface WorkDocument {
  id: string;
  externalId: string;
  title: string;
  documentType: WorkDocumentType;
  body: string;
  parentId?: string;
  project?: string;
  workItemId?: string;
  priority?: WorkItemPriority;
  labels: string[];
  source: WorkDocumentSource;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface WorkDocumentTree extends WorkDocument {
  children: WorkDocumentTree[];
}

export interface WorkDocumentCreate {
  title: string;
  documentType?: WorkDocumentType;
  body?: string;
  parentId?: string;
  project?: string;
  workItemId?: string;
  priority?: WorkItemPriority;
  labels?: readonly string[];
  source?: WorkDocumentSource;
}

export interface WorkDocumentUpdate {
  title?: string;
  documentType?: WorkDocumentType;
  body?: string;
  parentId?: string | null;
  project?: string | null;
  workItemId?: string | null;
  priority?: WorkItemPriority | null;
  labels?: readonly string[];
}

export interface WorkDocumentFilter {
  query?: string;
  documentType?: WorkDocumentType;
  project?: string;
  parentId?: string | null;
  root?: boolean;
  limit?: number;
  sort?: 'id' | 'title' | 'updated' | 'created';
  order?: 'asc' | 'desc';
}

export interface WorkDocumentBundle {
  schema: typeof WORK_DOCUMENT_BUNDLE_SCHEMA;
  exportedAt: string;
  rootDocumentId: string;
  documents: WorkDocument[];
}

export interface WorkDocumentShareResult {
  schema: typeof WORK_DOCUMENT_BUNDLE_SCHEMA;
  path: string;
  rootDocumentId: string;
  count: number;
}

export interface WorkDocumentImportOptions {
  /** Markdown file, directory of Markdown files, or a share-bundle path. */
  input?: string;
  /** Inline bundle/Markdown contents, used by CLI stdin and API consumers. */
  text?: string;
  format?: 'markdown' | 'bundle';
  parentId?: string;
  project?: string | null;
  /** Apply an explicit priority override, null to clear, or undefined to retain shared priorities. */
  priority?: WorkItemPriority | null;
  documentType?: WorkDocumentType;
  workItemId?: string | null;
  agent?: string;
  title?: string;
  /** Replace shared labels when supplied; otherwise retain shared labels. */
  labels?: readonly string[];
}

interface DocumentStore {
  version: typeof WORK_DOCUMENT_STORE_VERSION;
  nextId: number;
  documents: WorkDocument[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== 'string') throw new WorkItemError(`Document ${name} must be a string.`);
  return value;
}

function optionalString(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  return requiredString(value, name);
}

function cleanTitle(value: string): string {
  const title = value.trim();
  if (!title) throw new WorkItemError('Document title is required.');
  if (title.length > 512) throw new WorkItemError('Document title must be at most 512 characters.');
  return title;
}

function cleanType(value: string | undefined): WorkDocumentType {
  const normalized = (value ?? 'note').trim().toLowerCase();
  if (!WORK_DOCUMENT_TYPES.includes(normalized as WorkDocumentType)) {
    throw new WorkItemError(`Document kind must be one of ${WORK_DOCUMENT_TYPES.join(', ')}.`);
  }
  return normalized as WorkDocumentType;
}

function cleanPriority(value: WorkItemPriority | undefined): WorkItemPriority | undefined {
  if (value === undefined) return undefined;
  if (![0, 1, 2, 3, 4].includes(value)) throw new WorkItemError('Document priority must be 0 through 4.');
  return value;
}

function cleanLabels(values: readonly string[]): string[] {
  const labels = new Map<string, string>();
  for (const raw of values) {
    for (const value of raw.split(',')) {
      const label = value.trim();
      if (label && !labels.has(label.toLowerCase())) labels.set(label.toLowerCase(), label);
    }
  }
  return [...labels.values()];
}

function cleanSource(value: WorkDocumentSource | undefined): WorkDocumentSource {
  const kind = value?.kind ?? 'local';
  if (!['local', 'agent', 'bundle'].includes(kind)) throw new WorkItemError('Unknown document source kind.');
  const source: WorkDocumentSource = { kind };
  if (value?.agent !== undefined) {
    const agent = requiredString(value.agent, 'source agent').trim();
    if (agent) source.agent = agent;
  }
  if (value?.path !== undefined) {
    const path = requiredString(value.path, 'source path').trim();
    // Imported origin hints are metadata, not paths to follow on another host.
    if (path && !path.includes('\0')) source.path = path;
  }
  return source;
}

function documentIdNumber(id: string): number {
  const match = /^doc-([1-9]\d*)$/i.exec(id);
  return match ? Number.parseInt(match[1], 10) : Number.POSITIVE_INFINITY;
}

function compareIds(a: string, b: string): number {
  const result = documentIdNumber(a) - documentIdNumber(b);
  return result || a.localeCompare(b);
}

function normalizeDocument(value: unknown): WorkDocument {
  if (!isRecord(value)) throw new WorkItemError('Document must be a JSON object.');
  const id = requiredString(value.id, 'id');
  if (!/^doc-[1-9]\d*$/.test(id)) throw new WorkItemError(`Invalid document id '${id}'.`);
  const idNumber = documentIdNumber(id);
  if (!Number.isSafeInteger(idNumber) || idNumber > LAST_DOCUMENT_ID) throw new WorkItemError(`Document id '${id}' exceeds the supported counter range.`);
  const externalId = requiredString(value.externalId, 'externalId');
  if (externalId !== `DOC-${idNumber}`) throw new WorkItemError(`Document ${id} has an inconsistent externalId.`);
  const title = cleanTitle(requiredString(value.title, 'title'));
  if (typeof value.body !== 'string') throw new WorkItemError(`Document ${id} body must be a string.`);
  if (!isRecord(value.source)) throw new WorkItemError(`Document ${id} source must be an object.`);
  if (!Number.isSafeInteger(value.revision) || (value.revision as number) < 1 || (value.revision as number) > LAST_DOCUMENT_ID) {
    throw new WorkItemError(`Document ${id} revision must be a positive integer.`);
  }
  const document: WorkDocument = {
    id,
    externalId,

    title,
    documentType: cleanType(requiredString(value.documentType, 'documentType')),
    body: value.body,
    labels: Array.isArray(value.labels) ? cleanLabels(value.labels.map((label) => requiredString(label, 'label'))) : (() => {
      throw new WorkItemError(`Document ${id} labels must be an array.`);
    })(),
    source: cleanSource(value.source as unknown as WorkDocumentSource),
    revision: value.revision as number,
    createdAt: requiredString(value.createdAt, 'createdAt'),
    updatedAt: requiredString(value.updatedAt, 'updatedAt'),
  };
  const parentId = optionalString(value.parentId, 'parentId');
  const project = optionalString(value.project, 'project');
  const workItemId = optionalString(value.workItemId, 'workItemId');
  if (parentId !== undefined && parentId) document.parentId = parentId;
  if (project !== undefined && project) document.project = project;
  if (workItemId !== undefined && workItemId) document.workItemId = workItemId;
  if (value.priority !== undefined && value.priority !== null) {
    const priority = value.priority;
    if (typeof priority !== 'number') throw new WorkItemError(`Document ${id} priority must be 0 through 4.`);
    document.priority = cleanPriority(priority as WorkItemPriority);
  }
  return document;
}

function assertAcyclic(documents: readonly WorkDocument[]): void {
  const byId = new Map(documents.map((document) => [document.id, document]));
  if (byId.size !== documents.length) throw new WorkItemError('Document ids must be unique.');
  for (const document of documents) {
    if (document.parentId && !byId.has(document.parentId)) {
      throw new WorkItemError(`Document ${document.id} has unknown parent ${document.parentId}.`);
    }
  }
  for (const start of documents) {
    const visited = new Set<string>();
    let current: WorkDocument | undefined = start;
    while (current?.parentId) {
      if (visited.has(current.id)) throw new WorkItemError(`Document parent cycle at ${current.id}.`);
      visited.add(current.id);
      current = byId.get(current.parentId);
    }
  }
}

/** Include nested folders but never follow directory symlinks out of the root. */
async function markdownFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  const maxFiles = 1000;
  const maxEntries = 10_000;
  let visited = 0;
  const walk = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      visited += 1;
      if (visited > maxEntries) throw new WorkItemError(`Directory import is limited to ${maxEntries} visited entries.`);
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && ['.md', '.markdown'].includes(extname(entry.name).toLowerCase())) {
        files.push(path);
        // Stop at the boundary rather than traversing and retaining an unbounded tree.
        if (files.length > maxFiles) throw new WorkItemError(`Directory import is limited to ${maxFiles} Markdown files.`);
      }
    }
  };
  await walk(root);
  return files;
}

function parseBundle(value: unknown): WorkDocumentBundle {
  if (!isRecord(value) || value.schema !== WORK_DOCUMENT_BUNDLE_SCHEMA) {
    throw new WorkItemError(`Expected share bundle schema ${WORK_DOCUMENT_BUNDLE_SCHEMA}.`);
  }
  if (!Array.isArray(value.documents) || value.documents.length < 1 || value.documents.length > 10_000) {
    throw new WorkItemError('Share bundle must contain between 1 and 10000 documents.');
  }
  const rootDocumentId = requiredString(value.rootDocumentId, 'rootDocumentId');
  const documents = value.documents.map(normalizeDocument);
  if (!documents.some((document) => document.id === rootDocumentId)) {
    throw new WorkItemError(`Share bundle root ${rootDocumentId} is not in its documents.`);
  }
  // An exported root or subtree cannot refer sideways to an unexported branch.
  const included = new Set(documents.map((document) => document.id));
  const root = documents.find((document) => document.id === rootDocumentId)!;
  // Only the exported root may refer to an ancestor outside the artifact.
  // Strip that reference for graph validation; import also detaches it unless
  // the recipient explicitly selects a destination parent.
  assertAcyclic(documents.map((document) => document.id === root.id ? { ...document, parentId: undefined } : document));
  // A subtree root may still point at its unexported parent. That must not
  // hide a cycle that loops back through a descendant to the exported root.
  for (const document of documents) {
    const visited = new Set<string>();
    let current: WorkDocument | undefined = document;
    while (current?.parentId && included.has(current.parentId)) {
      if (visited.has(current.id)) throw new WorkItemError(`Document ${document.id} reaches a parent cycle through the export boundary.`);
      visited.add(current.id);
      current = documents.find((candidate) => candidate.id === current?.parentId);
    }
  }
  const subtree = collectSubtree(documents, root.id);
  if (subtree.length !== documents.length) {
    throw new WorkItemError('Share bundle must contain only the root document and its descendants.');
  }
  for (const document of documents) {
    if (document.id !== rootDocumentId && document.parentId && !included.has(document.parentId)) {
      throw new WorkItemError(`Nested document ${document.id} has a parent outside the share bundle.`);
    }
  }
  return {
    schema: WORK_DOCUMENT_BUNDLE_SCHEMA,
    exportedAt: requiredString(value.exportedAt, 'exportedAt'),
    rootDocumentId,
    documents,
  };
}

function collectSubtree(documents: readonly WorkDocument[], id: string): WorkDocument[] {
  const byParent = new Map<string, WorkDocument[]>();
  for (const document of documents) {
    if (!document.parentId) continue;
    const siblings = byParent.get(document.parentId) ?? [];
    siblings.push(document);
    byParent.set(document.parentId, siblings);
  }
  const result: WorkDocument[] = [];
  const walk = (document: WorkDocument): void => {
    result.push(document);
    const children = byParent.get(document.id) ?? [];
    for (const child of [...children].sort((a, b) => compareIds(a.id, b.id))) walk(child);
  };
  const root = documents.find((document) => document.id === id);
  if (root) walk(root);
  return result;
}

/** Never replace an existing artifact: sharing is copy-on-create. */
async function writeTextExclusive(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const handle = await open(path, 'wx', 0o600);
  try {
    await handle.writeFile(content, 'utf8');
  } finally {
    await handle.close();
  }
}

export class LocalWorkDocuments {
  private readonly provider: WorkItemProvider;
  private readonly file: string;

  public constructor(private readonly cwd: string) {
    this.provider = createLocalProvider({ cwd });
    this.file = join(dirname(localWorkFilePath(cwd)), 'documents.json');
  }

  private async read(): Promise<DocumentStore> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(this.file, 'utf8'));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return { version: WORK_DOCUMENT_STORE_VERSION, nextId: 1, documents: [] };
      if (error instanceof SyntaxError) throw new WorkItemError('documents.json is not valid JSON; no documents were changed.');
      throw error;
    }
    if (!isRecord(parsed) || parsed.version !== WORK_DOCUMENT_STORE_VERSION || !Array.isArray(parsed.documents)) {
      throw new WorkItemError('Unsupported documents.json store; expected version 1.');
    }
    const documents = parsed.documents.map(normalizeDocument);
    assertAcyclic(documents);
    const nextId = parsed.nextId;
    if (typeof nextId !== 'number' || !Number.isSafeInteger(nextId) || nextId < 1) {
      throw new WorkItemError('documents.json nextId must be a positive safe integer.');
    }
    const largest = documents.reduce((max, document) => Math.max(max, documentIdNumber(document.id)), 0);
    if (nextId <= largest) throw new WorkItemError('documents.json nextId would reuse an existing document id.');
    return { version: WORK_DOCUMENT_STORE_VERSION, nextId, documents };
  }

  private async mutate<T>(operation: () => Promise<T>): Promise<T> {
    await mkdir(dirname(this.file), { recursive: true });
    const lockPath = `${this.file}.lock`;
    const token = `${process.pid}-${randomUUID()}`;
    const deadline = Date.now() + 10_000;
    for (;;) {
      try {
        // Keep the descriptor open for the entire mutation. A process crash
        // closes it, but a stale lock file may require explicit operator cleanup.
        const handle = await open(lockPath, 'wx', 0o600);
        try {
          await handle.writeFile(token, 'utf8');
          return await operation();
        } finally {
          // Removing this inode while its descriptor is open cannot remove a
          // successor's separately-created lock file.
          try {
            await rm(lockPath, { force: true });
          } finally {
            await handle.close();
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (Date.now() >= deadline) {
          throw new WorkItemError(`Timed out waiting for the local document store lock '${lockPath}'; no documents were changed. If no document command is running, remove the stale lock and retry.`);
        }
        await delay(20 + Math.floor(Math.random() * 20));
      }
    }
  }

  private async write(store: DocumentStore): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    const temporary = join(dirname(this.file), `.documents.json.${process.pid}.${Date.now()}.${randomUUID()}.tmp`);
    try {
      const handle = await open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(`${JSON.stringify(store, null, 2)}\n`, 'utf8');
      } finally {
        await handle.close();
      }
      await rename(temporary, this.file);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  private requireDocument(store: DocumentStore, reference: string): WorkDocument {
    const wanted = reference.trim().toLowerCase().replace(/^local:/, '');
    const document = store.documents.find((entry) =>
      entry.id.toLowerCase() === wanted || entry.externalId.toLowerCase() === wanted,
    );
    if (!document) throw new WorkItemError(`Work document not found: ${reference}`);
    return document;
  }

  private async assertReferences(
    input: { project?: string | null; workItemId?: string | null },
  ): Promise<{ project?: string | null; workItemId?: string | null }> {
    const result = { ...input };
    if (input.project) {
      const projects = await this.provider.listProjects?.() ?? [];
      const match = projects.find((project) =>
        project.id === input.project || project.name.toLowerCase() === input.project!.toLowerCase(),
      );
      if (!match) throw new WorkItemError(`Unknown project '${input.project}'. Create it with 'dirgha work project create'.`);
      result.project = match.id;
    }
    if (input.workItemId) {
      const item = await this.provider.get(input.workItemId);
      result.workItemId = item.id;
    }
    return result;
  }

  public async create(input: WorkDocumentCreate): Promise<WorkDocument> {
    return this.mutate(() => this.createUnlocked(input));
  }

  private async createUnlocked(input: WorkDocumentCreate): Promise<WorkDocument> {
    const store = await this.read();
    const references = await this.assertReferences({ project: input.project, workItemId: input.workItemId });
    let parentId: string | undefined;
    if (input.parentId) parentId = this.requireDocument(store, input.parentId).id;
    const at = new Date().toISOString();
    const id = allocateDocumentId(store);
    const document: WorkDocument = {
      id,
      externalId: `DOC-${store.nextId - 1}`,
      title: cleanTitle(input.title),
      documentType: cleanType(input.documentType),
      body: input.body ?? '',
      ...cleanOptionalReferences({ parentId, project: references.project, workItemId: references.workItemId }),
      priority: cleanPriority(input.priority),
      labels: cleanLabels(input.labels ?? []),
      source: cleanSource(input.source),
      revision: 1,
      createdAt: at,
      updatedAt: at,
    };
    if (document.priority === undefined) delete document.priority;
    if (typeof document.body !== 'string') throw new WorkItemError('Document body must be a string.');
    store.documents.push(document);
    await this.write(store);
    return structuredClone(document);
  }

  public async get(id: string): Promise<WorkDocument> {
    const store = await this.read();
    return structuredClone(this.requireDocument(store, id));
  }

  public async list(filter: WorkDocumentFilter = {}): Promise<WorkDocument[]> {
    const store = await this.read();
    const documentType = filter.documentType ? cleanType(filter.documentType) : undefined;
    const project = filter.project === undefined
      ? undefined
      : (await this.assertReferences({ project: filter.project })).project;
    let documents = store.documents.filter((document) => {
      if (documentType && document.documentType !== documentType) return false;
      if (project !== undefined && document.project?.toLowerCase() !== project?.toLowerCase()) return false;
      if (filter.root && document.parentId) return false;
      if (filter.parentId !== undefined) {
        if (filter.parentId === null) return !document.parentId;
        if (document.parentId !== this.requireDocument(store, filter.parentId).id) return false;
      }
      if (filter.query) {
        const haystack = [document.title, document.externalId, document.body, document.project ?? '',
          document.workItemId ?? '', document.source.agent ?? '', ...document.labels].join('\n').toLowerCase();
        if (!filter.query.toLowerCase().split(/\s+/).filter(Boolean).every((token) => haystack.includes(token))) return false;
      }
      return true;
    });
    const field = filter.sort ?? 'id';
    const factor = filter.order === 'desc' ? -1 : 1;
    documents = documents.sort((a, b) => {
      if (field === 'id') return factor * compareIds(a.id, b.id);
      const first = field === 'title' ? a.title : field === 'created' ? a.createdAt : a.updatedAt;
      const second = field === 'title' ? b.title : field === 'created' ? b.createdAt : b.updatedAt;
      return factor * (first.localeCompare(second) || compareIds(a.id, b.id));
    });
    if (filter.limit !== undefined) {
      if (!Number.isSafeInteger(filter.limit) || filter.limit < 0) throw new WorkItemError('Document limit must be a non-negative integer.');
      documents = documents.slice(0, filter.limit);
    }
    return structuredClone(documents);
  }

  public async tree(id?: string): Promise<WorkDocumentTree[]> {
    const store = await this.read();
    const rootId = id ? this.requireDocument(store, id).id : undefined;
    const documents = rootId ? collectSubtree(store.documents, rootId) : await this.list();
    const children = new Map<string, WorkDocument[]>();
    for (const document of documents) {
      const parent = document.parentId ?? '';
      const siblings = children.get(parent) ?? [];
      siblings.push(document);
      children.set(parent, siblings);
    }
    const roots = rootId ? documents.filter((document) => document.id === rootId) : documents.filter((document) => !document.parentId);
    const build = (document: WorkDocument): WorkDocumentTree => ({
      ...structuredClone(document),
      children: (children.get(document.id) ?? []).sort((a, b) => compareIds(a.id, b.id)).map(build),
    });
    return roots.sort((a, b) => compareIds(a.id, b.id)).map(build);
  }

  public async ancestry(id: string): Promise<WorkDocument[]> {
    const store = await this.read();
    let document = this.requireDocument(store, id);
    const path = [document];
    while (document.parentId) {
      document = this.requireDocument(store, document.parentId);
      path.unshift(document);
    }
    return structuredClone(path);
  }

  public async update(id: string, input: WorkDocumentUpdate): Promise<WorkDocument> {
    return this.mutate(() => this.updateUnlocked(id, input));
  }

  private async updateUnlocked(id: string, input: WorkDocumentUpdate): Promise<WorkDocument> {
    const store = await this.read();
    const document = this.requireDocument(store, id);
    const references = await this.assertReferences({ project: input.project, workItemId: input.workItemId });
    const original = structuredClone(document);
    if (input.title !== undefined) document.title = cleanTitle(input.title);
    if (input.documentType !== undefined) document.documentType = cleanType(input.documentType);
    if (input.body !== undefined) {
      if (typeof input.body !== 'string') throw new WorkItemError('Document body must be a string.');
      document.body = input.body;
    }
    if (input.parentId !== undefined) {
      const parentId = input.parentId === null ? undefined : this.requireDocument(store, input.parentId).id;
      if (parentId === document.id || (parentId && collectSubtree(store.documents, document.id).some((entry) => entry.id === parentId))) {
        throw new WorkItemError('Document parent would create a cycle.');
      }
      if (parentId) document.parentId = parentId;
      else delete document.parentId;
    }
    if (input.project !== undefined) {
      if (references.project) document.project = references.project;
      else delete document.project;
    }
    if (input.workItemId !== undefined) {
      if (references.workItemId) document.workItemId = references.workItemId;
      else delete document.workItemId;
    }
    if (input.priority !== undefined) {
      const priority = input.priority === null ? undefined : cleanPriority(input.priority);
      if (priority === undefined) delete document.priority;
      else document.priority = priority;
    }
    if (input.labels !== undefined) document.labels = cleanLabels(input.labels);
    if (JSON.stringify(document) === JSON.stringify(original)) return structuredClone(document);
    if (document.revision >= LAST_DOCUMENT_ID) throw new WorkItemError(`Document '${document.id}' revision cannot be incremented safely.`);
    document.revision += 1;
    document.updatedAt = new Date().toISOString();
    await this.write(store);
    return structuredClone(document);
  }

  public async share(id: string, outputPath: string): Promise<WorkDocumentShareResult> {
    if (!outputPath.trim()) throw new WorkItemError('Shared document output path is required.');
    const store = await this.read();
    const root = this.requireDocument(store, id);
    const documents = collectSubtree(store.documents, root.id);
    const bundle: WorkDocumentBundle = {
      schema: WORK_DOCUMENT_BUNDLE_SCHEMA,
      exportedAt: new Date().toISOString(),
      rootDocumentId: root.id,
      documents,
    };
    const path = resolve(this.cwd, outputPath);
    await writeTextExclusive(path, `${JSON.stringify(bundle, null, 2)}\n`);
    return { schema: WORK_DOCUMENT_BUNDLE_SCHEMA, path, rootDocumentId: root.id, count: documents.length };
  }

  public async import(options: WorkDocumentImportOptions): Promise<{ documents: WorkDocument[]; roots: string[] }> {
    return this.mutate(() => this.importUnlocked(options));
  }

  private async importUnlocked(options: WorkDocumentImportOptions): Promise<{ documents: WorkDocument[]; roots: string[] }> {
    if ((options.input === undefined) === (options.text === undefined)) {
      throw new WorkItemError('Import requires exactly one input path or inline text.');
    }
    const store = await this.read();
    const destinationParent = options.parentId ? this.requireDocument(store, options.parentId).id : undefined;
    let additions: WorkDocument[];
    let roots: string[];
    const format = options.format ?? (options.input?.toLowerCase().endsWith('.json') ? 'bundle' : 'markdown');
    if (format === 'bundle') {
      const file = options.input ? resolve(this.cwd, options.input) : undefined;
      let parsed: unknown;
      try {
        parsed = JSON.parse(file ? await readFile(file, 'utf8') : options.text!);
      } catch (error) {
        if (error instanceof SyntaxError) throw new WorkItemError('Shared document bundle is not valid JSON.');
        throw error;
      }
      const bundle = parseBundle(parsed);
      const ids = new Set(bundle.documents.map((entry) => entry.id));
      const collisions = bundle.documents.filter((entry) => this.hasDocument(store, entry.id) || this.hasDocument(store, entry.externalId));
      if (collisions.length > 0) throw new WorkItemError(`Import would reuse document ids: ${collisions.map((entry) => entry.id).join(', ')}.`);
      additions = [];
      for (const entry of bundle.documents) {
        const references = await this.assertReferences({
          // Workspace-local IDs cannot establish cross-workspace identity. Even
          // an equal recipient ID may belong to an entirely different object.
          project: options.project !== undefined ? options.project : (entry.project ? assertExplicitSharedReference(entry, 'project') : undefined),
          workItemId: options.workItemId !== undefined ? options.workItemId : (entry.workItemId ? assertExplicitSharedReference(entry, 'workItemId') : undefined),
        });
        const parentId = entry.parentId && ids.has(entry.parentId)
          ? entry.parentId
          : destinationParent;
        const addition = structuredClone(entry);
        delete addition.parentId;
        delete addition.project;
        delete addition.workItemId;
        Object.assign(addition, cleanOptionalReferences({ parentId, project: references.project, workItemId: references.workItemId }));
        if (options.priority !== undefined) {
          addition.priority = cleanPriority(options.priority ?? undefined);
          if (addition.priority === undefined) delete addition.priority;
        }
        if (options.documentType !== undefined) addition.documentType = cleanType(options.documentType);
        if (options.labels !== undefined) addition.labels = cleanLabels(options.labels);
        addition.source = cleanSource({ kind: 'bundle', agent: options.agent, path: file ? basename(file) : 'stdin' });
        additions.push(addition);
      }
      roots = [bundle.rootDocumentId];
    } else if (options.text !== undefined) {
      if (options.title === undefined) throw new WorkItemError('Inline Markdown import requires --title.');
      const document = await this.createDraft(store, {
        title: options.title, documentType: options.documentType, body: options.text,
        parentId: destinationParent, project: options.project, workItemId: options.workItemId,
        priority: options.priority, agent: options.agent, sourcePath: 'stdin',
      });
      additions = [document];
      roots = [document.id];
    } else {
      const input = resolve(this.cwd, options.input!);
      let stat;
      try {
        stat = await statFile(input);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new WorkItemError(`Document import not found: ${options.input}`);
        throw error;
      }
      if (stat.isDirectory() && options.format === 'markdown') {
        throw new WorkItemError('Explicit Markdown format accepts a Markdown file, not a directory.');
      }
      if (stat.isDirectory() && options.title !== undefined) throw new WorkItemError('--title cannot be used with directory import.');
      const files = stat.isDirectory() ? await markdownFiles(input) : [input];
      if (!stat.isDirectory() && !['.md', '.markdown'].includes(extname(input).toLowerCase())) {
        throw new WorkItemError('Markdown import expects a .md or .markdown file (use .json for a share bundle).');
      }
      // Directory walks enforce the cap as they discover matching files.
      additions = [];
      roots = [];
      const directoryPages = new Map<string, string>();
      for (const file of files) {
        let parentId = destinationParent;
        const origin = stat.isDirectory() ? relative(input, file).split(sep).join('/') : basename(file);
        if (stat.isDirectory()) {
          const segments = origin.split('/');
          segments.pop();
          let directory = '';
          for (const segment of segments) {
            directory = directory ? `${directory}/${segment}` : segment;
            const previousParent = parentId;
            const existing = directoryPages.get(directory);
            if (existing) {
              parentId = existing;
              continue;
            }
            const directoryPage = await this.createDraft(store, {
              title: segment, documentType: 'note', body: '', parentId: previousParent,
              project: options.project, agent: options.agent, sourcePath: directory,
              workItemId: options.workItemId, priority: options.priority,
            });
            store.documents.push(directoryPage);
            additions.push(directoryPage);
            directoryPages.set(directory, directoryPage.id);
            parentId = directoryPage.id;
          }
        }
        const body = await readFile(file, 'utf8');
        const markdown = markdownDocument(body, file, options.title);
        const document = await this.createDraft(store, {
          ...markdown,
          documentType: options.documentType,
          parentId, project: options.project, workItemId: options.workItemId,
          ...(options.labels !== undefined ? { labels: cleanLabels(options.labels) } : {}),
          priority: options.priority, agent: options.agent, sourcePath: origin,
        });
        store.documents.push(document);
        additions.push(document);
        roots.push(document.id);
      }
    }
    if (additions.length === 0) throw new WorkItemError('No Markdown documents found to share or import; nothing changed.');
    const combined = format === 'markdown' && options.text === undefined
      ? store.documents
      : [...store.documents, ...additions];
    assertAcyclic(combined);
    if (format !== 'markdown' || options.text !== undefined) store.documents.push(...additions);
    store.nextId = Math.max(store.nextId, ...store.documents.map((document) => documentIdNumber(document.id) + 1));
    if (!Number.isSafeInteger(store.nextId) || store.nextId > Number.MAX_SAFE_INTEGER) {
      throw new WorkItemError('Document id counter exhausted its supported range; nothing changed.');
    }
    await this.write(store);
    if (format === 'markdown') {
      roots = additions.filter((entry) => entry.parentId === destinationParent).map((entry) => entry.id);
    }
    return { documents: structuredClone(additions), roots };
  }

  private hasDocument(store: DocumentStore, id: string): boolean {
    return store.documents.some((document) => document.id.toLowerCase() === id.toLowerCase() || document.externalId.toLowerCase() === id.toLowerCase());
  }

  private async createDraft(store: DocumentStore, input: {
    title: string;
    documentType?: WorkDocumentType;
    body: string;
    parentId?: string;
    project?: string | null;
    workItemId?: string | null;
    priority?: WorkItemPriority | null;
    agent?: string;
    /** Apply the same labels to every imported Markdown document. */
    labels?: readonly string[];
    sourcePath: string;
  }): Promise<WorkDocument> {
    const references = await this.assertReferences({ project: input.project, workItemId: input.workItemId });
    const at = new Date().toISOString();
    const id = allocateDocumentId(store);
    const document: WorkDocument = {
      id,
      externalId: `DOC-${id.slice(4)}`,
      title: cleanTitle(input.title),
      documentType: cleanType(input.documentType),
      body: input.body,
      ...cleanOptionalReferences({ parentId: input.parentId, project: references.project, workItemId: references.workItemId }),
      priority: cleanPriority(input.priority ?? undefined),
      labels: cleanLabels(input.labels ?? []),
      source: cleanSource({ kind: 'agent', agent: input.agent, path: input.sourcePath }),
      revision: 1,
      createdAt: at,
      updatedAt: at,
    };
    if (document.priority === undefined) delete document.priority;
    return document;
  }
}

function allocateDocumentId(store: DocumentStore): string {
  if (!Number.isSafeInteger(store.nextId) || store.nextId < 1 || store.nextId > LAST_DOCUMENT_ID) {
    throw new WorkItemError('Document id counter exhausted its supported range; no document was created.');
  }
  const number = store.nextId++;
  return `doc-${number}`;
}

function assertExplicitSharedReference(document: WorkDocument, field: 'project' | 'workItemId'): never {
  const option = field === 'project' ? '--project <id-or-name>' : '--item <WORK-id>';
  const clear = field === 'project' ? '--project none' : '--item none';
  throw new WorkItemError(
    `Document ${document.id} carries ${field} '${document[field]}'. ` +
    'Shared workspace-local IDs cannot be re-bound automatically; explicitly use ' +
    `${option} to bind a recipient object or ${clear} to detach.`,
  );
}

function cleanOptionalReferences(input: { parentId?: string | null; project?: string | null; workItemId?: string | null }): {
  parentId?: string;
  project?: string;
  workItemId?: string;
} {
  return {
    ...(input.parentId ? { parentId: input.parentId } : {}),
    ...(input.project ? { project: input.project } : {}),
    ...(input.workItemId ? { workItemId: input.workItemId } : {}),
  };
}

function markdownDocument(body: string, file: string, override?: string): { title: string; body: string } {
  if (override !== undefined) return { title: cleanTitle(override), body };
  const heading = firstMarkdownHeading(body);
  const fallback = basename(file).replace(/\.(md|markdown)$/i, '').replace(/[-_]+/g, ' ');
  return {
    title: cleanTitle(heading?.title ?? fallback),
    body: heading ? body.slice(0, heading.start) + body.slice(heading.end) : body,
  };
}

/** Locate the first non-indented H1 outside backtick/tilde fenced code blocks. */
function firstMarkdownHeading(body: string): { title: string; start: number; end: number } | undefined {
  let offset = 0;
  let fence: { marker: string; length: number } | undefined;
  for (const match of body.matchAll(/.*(?:\r\n|\n|\r|$)/g)) {
    const line = match[0];
    if (!line) break;
    const text = line.replace(/(?:\r\n|\n|\r)$/, '');
    const boundary = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text);
    if (fence) {
      if (boundary && boundary[1]![0] === fence.marker && boundary[1]!.length >= fence.length && !boundary[2]!.trim()) {
        fence = undefined;
      }
    } else if (boundary) {
      fence = { marker: boundary[1]![0]!, length: boundary[1]!.length };
    } else {
      const heading = /^ {0,3}#[ \t]+(.+?)[ \t]*$/.exec(text);
      if (heading) return { title: heading[1]!, start: offset, end: offset + line.length };
    }
    offset += line.length;
  }
  return undefined;
}
