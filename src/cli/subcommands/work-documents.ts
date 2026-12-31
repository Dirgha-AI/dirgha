/**
 * CLI for local-first typed work documents (A10).
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseFlags, type ParsedFlags } from '../flags.js';
import { parseListFlag } from '../../work/query.js';
import {
  LocalWorkDocuments,
  WORK_DOCUMENT_TYPES,
  type WorkDocument,
  type WorkDocumentCreate,
  type WorkDocumentFilter,
  type WorkDocumentTree,
  type WorkDocumentUpdate,
} from '../../work/documents.js';
import { WorkItemError } from '../../work/types.js';

type Flags = ParsedFlags['flags'];

const HELP = `Usage: dirgha work doc <create|list|show|update|tree|share|import> [options]

Typed project documents and nested pages, persisted locally in .dirgha/work/.
By default, 'new', 'add' and 'edit' alias create and update; 'get' aliases show.
Documents are local even when the work-item tracker uses a remote provider.

  create --title <text> [--kind spec|prd|note|decision] [--body <markdown>|--body-file <path>|--stdin]
         [--parent <DOC-id>] [--project <id-or-name>] [--item <WORK-id>]
         [--labels a,b] [--priority 0-4] [--agent <name>] [--json]
  list   [--query <text>] [--kind <kind>] [--parent <DOC-id>|--root]
         [--project <id-or-name>] [--sort id|title|updated|created]
         [--order asc|desc] [--limit <n>] [--json]
  show   <DOC-id> [--json]          Show a page, its ancestry and children
  update <DOC-id> [title/body/kind/parent/project/item/labels/priority changes]
         Use --parent none, --project none, --item none or --priority none to clear.
  tree   [DOC-id] [--json]          Display the complete hierarchy or one subtree
  share  <DOC-id> --out <bundle.json> [--json]
                                   Export a page and its descendants without overwriting
  import [<Markdown-file>|<directory>|<bundle.json>|--stdin] [--bundle]
         [--title <text>] [--kind <kind>] [--parent <DOC-id>|--root]
         [--project <id-or-name>] [--item <WORK-id>] [--priority 0-4]
         [--agent <session-or-agent>] [--labels a,b] [--json]

--format markdown explicitly selects a Markdown file, not a directory.
--markdown selects the same format; --format json is an alias for --bundle.
Import creates agent provenance; it never executes document content. Directory
imports preserve relative folders as note pages and do not follow symlinks.
--stdin imports Markdown unless --bundle is given; it requires --title for
Markdown. Bundle imports retain ids, revisions and subtree structure; duplicate
ids are rejected atomically. Explicitly re-bind any shared --project/--item
reference or use 'none' to detach; equal recipient IDs are not trusted.
--kind/--labels/--priority override bundle metadata; --priority none clears it.
--parent attaches a subtree whose root had an out-of-bundle parent. Sharing
creates a local, private-by-default JSON file, not a public URL or remote sync.
`;

function optional(flags: Flags, key: string): string | undefined {
  const value = flags[key];
  if (value === true) throw new WorkItemError(`--${key} requires a value.`);
  return value === undefined ? undefined : value as string;
}

function integer(flags: Flags, key: string): number | undefined {
  const raw = optional(flags, key);
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw.trim())) throw new WorkItemError(`--${key} must be a non-negative integer.`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) throw new WorkItemError(`--${key} is too large.`);
  return value;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

async function bodyFrom(flags: Flags, cwd: string, allowDefault: boolean): Promise<string | undefined> {
  const body = optional(flags, 'body');
  const file = optional(flags, 'body-file');
  const selected = [body !== undefined, file !== undefined, flags.stdin === true].filter(Boolean).length;
  if (selected > 1) throw new WorkItemError('Use only one of --body, --body-file or --stdin.');
  if (body !== undefined) return body;
  if (file !== undefined) return readFile(resolve(cwd, file), 'utf8');
  if (flags.stdin === true) return readStdin();
  return allowDefault ? '' : undefined;
}

function nullable(flags: Flags, key: string): string | null | undefined {
  const value = optional(flags, key);
  if (value?.trim().toLowerCase() === 'none') return null;
  return value;
}

function nullablePriority(flags: Flags): number | null | undefined {
  if (optional(flags, 'priority')?.trim().toLowerCase() === 'none') return null;
  return integer(flags, 'priority');
}

function inputFormat(flags: Flags, input?: string): 'markdown' | 'bundle' | undefined {
  const format = optional(flags, 'format');
  if (format && !['bundle', 'json', 'markdown', 'md'].includes(format)) {
    throw new WorkItemError('--format must be bundle or markdown.');
  }
  const explicitBundle = flags.bundle === true || format === 'bundle' || format === 'json';
  const explicitMarkdown = flags.markdown === true || format === 'markdown' || format === 'md';
  if (explicitBundle && explicitMarkdown) throw new WorkItemError('Use only one explicit input format.');
  if (explicitBundle) return 'bundle';
  if (explicitMarkdown) return 'markdown';
  if (input !== undefined) return input.toLowerCase().endsWith('.json') ? 'bundle' : 'markdown';
  return undefined;
}

function common(flags: Flags): Pick<WorkDocumentCreate, 'documentType' | 'project' | 'workItemId' | 'priority' | 'labels'> {
  const kind = optional(flags, 'kind');
  if (kind && !WORK_DOCUMENT_TYPES.includes(kind as WorkDocumentCreate['documentType'] & string)) {
    throw new WorkItemError(`--kind must be one of ${WORK_DOCUMENT_TYPES.join(', ')}.`);
  }
  const priority = optional(flags, 'priority');
  return {
    documentType: kind as WorkDocumentCreate['documentType'],
    project: nullable(flags, 'project') ?? undefined,
    workItemId: nullable(flags, 'item') ?? undefined,
    ...(priority === 'none' ? {} : { priority: integer(flags, 'priority') as WorkDocumentCreate['priority'] }),
    ...(flags.labels === undefined ? {} : { labels: parseListFlag(flags.labels) ?? [] }),
  };
}

function source(flags: Flags): WorkDocumentCreate['source'] {
  return { kind: 'local', agent: optional(flags, 'agent') };
}

function line(document: WorkDocument, depth = 0): string {
  const parent = document.parentId ? ` parent=${document.parentId}` : '';
  const item = document.workItemId ? ` item=${document.workItemId}` : '';
  const project = document.project ? ` project=${document.project}` : '';
  const labels = document.labels.length > 0 ? ` labels=${document.labels.join(',')}` : '';
  return `${'  '.repeat(depth)}${document.externalId} [${document.documentType}] ${document.title}${parent}${project}${item}${labels}`;
}

function renderTree(nodes: readonly WorkDocumentTree[], depth = 0): string {
  return nodes.map((node) => `${line(node, depth)}\n${renderTree(node.children, depth + 1)}`).filter(Boolean).join('\n');
}

function output(value: unknown, flags: Flags, human: () => string): number {
  if (flags.json === true) process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  else process.stdout.write(`${human().replace(/\n+$/, '')}\n`);
  return 0;
}

/** Parse, validate and apply document verbs; errors are returned as exit 1. */
export async function runWorkDocuments(args: string[], flags: Flags, cwd: string): Promise<number> {
  try {
    if (!['local', undefined].includes(typeof flags.provider === 'string' ? flags.provider : undefined)) {
      throw new WorkItemError('work doc always uses the local workspace; --provider remote is not supported.');
    }
    const { positionals } = parseFlags(args);
    const sub = positionals[1];
    if (flags.help === true || flags.h === true || !sub) {
      process.stdout.write(HELP);
      return 0;
    }
    const verb = ({ new: 'create', add: 'create', edit: 'update', get: 'show' } as Record<string, string>)[sub] ?? sub;
    const store = new LocalWorkDocuments(cwd);
    switch (verb) {
      case 'create': {
        const title = optional(flags, 'title');
        if (!title) throw new WorkItemError('--title is required.');
        const parent = nullable(flags, 'parent');
        const document = await store.create({
          title,
          body: await bodyFrom(flags, cwd, true),
          parentId: parent === null ? undefined : parent,
          ...common(flags),
          source: source(flags),
        });
        return output(document, flags, () => line(document));
      }
      case 'list': {
        if (optional(flags, 'parent') !== undefined && flags.root === true) throw new WorkItemError('Use only one of --parent or --root.');
        const field = optional(flags, 'sort') ?? 'id';
        if (!['id', 'title', 'updated', 'created'].includes(field)) throw new WorkItemError('--sort must be id, title, updated or created.');
        const order = optional(flags, 'order') ?? (field === 'updated' || field === 'created' ? 'desc' : 'asc');
        if (!['asc', 'desc'].includes(order)) throw new WorkItemError('--order must be asc or desc.');
        const filter: WorkDocumentFilter = {
          query: optional(flags, 'query'),
          parentId: flags.root === true ? null : optional(flags, 'parent'),
          root: flags.root === true,
          limit: integer(flags, 'limit'),
          sort: field as WorkDocumentFilter['sort'],
          order: order as WorkDocumentFilter['order'],
          documentType: common(flags).documentType,
          project: optional(flags, 'project'),
        };
        const documents = await store.list(filter);
        return output(documents, flags, () => documents.length === 0 ? 'No documents.' : documents.map((document) => line(document)).join('\n'));
      }
      case 'show': {
        const id = positionals[2];
        if (!id) throw new WorkItemError('A DOC-id is required. Usage: dirgha work doc show <DOC-id>');
        const [document, ancestry, tree] = await Promise.all([store.get(id), store.ancestry(id), store.tree(id)]);
        return output({ document, ancestry, children: tree[0]?.children ?? [] }, flags, () =>
          `Path: ${ancestry.map((entry) => entry.externalId).join(' > ')}\n${line(document)} revision=${document.revision} updated=${document.updatedAt}\n\n${document.body || '(empty page)'}`,
        );
      }
      case 'update': {
        const id = positionals[2];
        if (!id) throw new WorkItemError('A DOC-id is required. Usage: dirgha work doc update <DOC-id> [options]');
        const input: WorkDocumentUpdate = common(flags);
        if (optional(flags, 'title') !== undefined) input.title = optional(flags, 'title');
        if (optional(flags, 'parent') !== undefined || flags.root === true) {
          if (optional(flags, 'parent') !== undefined && flags.root === true) throw new WorkItemError('Use only one of --parent or --root.');
          input.parentId = flags.root === true ? null : nullable(flags, 'parent');
        }
        if (flags.project !== undefined) input.project = nullable(flags, 'project');
        if (flags.item !== undefined) input.workItemId = nullable(flags, 'item');
        if (flags.priority !== undefined) input.priority = nullablePriority(flags) as WorkDocumentUpdate['priority'];
        if (flags.labels !== undefined) input.labels = parseListFlag(flags.labels) ?? [];
        input.body = await bodyFrom(flags, cwd, false);
        const document = await store.update(id, input);
        return output(document, flags, () => line(document));
      }
      case 'tree': {
        const trees = await store.tree(positionals[2]);
        return output(trees, flags, () => renderTree(trees) || 'No documents.');
      }
      case 'share': {
        const id = positionals[2];
        const out = optional(flags, 'out');
        if (!id || !out) throw new WorkItemError('Usage: dirgha work doc share <DOC-id> --out <bundle.json>');
        const shared = await store.share(id, out);
        return output(shared, flags, () => `Shared ${shared.count} document(s) to ${shared.path}\nLocal bundle only; no remote URL was published.`);
      }
      case 'import': {
        const input = optional(flags, 'from') ?? positionals[2];
        if (positionals.length > 3 || (optional(flags, 'from') !== undefined && positionals[2] !== undefined)) {
          throw new WorkItemError('Import accepts exactly one Markdown, directory or bundle source.');
        }
        const explicitFormat = flags.bundle === true || flags.markdown === true || flags.format !== undefined;
        const declaredFormat = inputFormat(flags, input);
        if (declaredFormat === 'bundle' && optional(flags, 'title') !== undefined) {
          throw new WorkItemError('--title applies to Markdown, not bundle import.');
        }
        if (input !== undefined && flags.stdin === true) throw new WorkItemError('Use an import path or --stdin, not both.');
        if (!input && flags.stdin !== true) throw new WorkItemError('Import requires a path or --stdin.');
        if (flags.root === true && flags.parent !== undefined) throw new WorkItemError('Use only one of --parent or --root.');
        const format = explicitFormat ? declaredFormat : undefined;
        const imported = await store.import({
          ...(flags.stdin === true ? { text: await readStdin() } : { input }),
          format,
          title: optional(flags, 'title'),
          agent: optional(flags, 'agent'),
          parentId: flags.root === true ? undefined : nullable(flags, 'parent') ?? undefined,
          ...common(flags),
          project: flags.project === undefined ? undefined : nullable(flags, 'project'),
          workItemId: flags.item === undefined ? undefined : nullable(flags, 'item'),
          priority: nullablePriority(flags),
        });
        return output(imported, flags, () =>
          `Imported ${imported.documents.length} document(s): ${imported.roots.join(', ')}\n${imported.documents.map((document) => line(document)).join('\n')}`,
        );
      }
      default:
        throw new WorkItemError(`Unknown doc verb '${sub}'.\n${HELP}`);
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (flags.json === true) process.stdout.write(`${JSON.stringify({ error: detail })}\n`);
    else process.stderr.write(`work doc: ${detail}\n`);
    return 1;
  }
}
