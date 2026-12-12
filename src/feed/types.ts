export type FeedFieldType = "string" | "number" | "boolean" | "instant" | "enum" | "link";
export type FeedQueryMode = "snapshot" | "paged";
export type FeedWriteClass = "control" | "record";
export type FeedConfirmMode = "none" | "click" | "typed";
export type FeedPaneTransport = "sandboxed-iframe" | "static-component";
export type FeedSortDirection = "asc" | "desc";
export type FeedHostMode = "local" | "cloud-readonly";

export interface FeedFieldDescriptor {
  key: string;
  type: FeedFieldType;
  label: string;
  tone?: Record<string, string>;
}

export interface FeedSortSpec {
  field: string;
  direction: FeedSortDirection;
}

export interface FeedProvenance {
  kind: string;
  detail?: string;
}

export interface FeedSourceDescriptor {
  sourceId: string;
  entityType: string;
  keyField: string;
  queryMode: FeedQueryMode;
  fields: FeedFieldDescriptor[];
  filterable?: string[];
  sortable?: string[];
  defaultSort?: FeedSortSpec;
  provenance?: FeedProvenance;
}

export interface FeedCommandDescriptor {
  commandId: string;
  label: string;
  target?: string | Record<string, unknown> | null;
  inputSchema?: Record<string, unknown>;
  writeClass: FeedWriteClass;
  confirm: FeedConfirmMode;
  availableIn: FeedHostMode[];
  cli?: string;
}

export interface FeedPaneDescriptor {
  paneId: string;
  title: string;
  transport: FeedPaneTransport;
  entry: string;
  tools?: string[];
}

export interface FeedDescriptor {
  schema: "feed-descriptor@1";
  feedId: string;
  publisher: string;
  title: string;
  sources: FeedSourceDescriptor[];
  commands?: FeedCommandDescriptor[];
  panes?: FeedPaneDescriptor[];
}

export interface FeedSourceRef {
  kind: string;
  repo?: string;
  sha?: string;
  path?: string;
  updatedAt?: string;
  detail?: string;
}

export interface FeedPage {
  schema: "feed-page@1";
  sourceId: string;
  rev: string;
  generatedAt: string;
  sourceRefs: FeedSourceRef[];
  rows: Record<string, unknown>[];
  nextCursor: string | null;
  warnings: string[];
}

export interface FeedQuery {
  filters?: Record<string, string | number | boolean | null>;
  sort?: FeedSortSpec;
  cursor?: string | null;
  limit?: number;
}

export interface FeedChange {
  schema: "feed-change@1";
  sourceIds: string[];
  rev: string;
}

export interface FeedClock {
  nowIso: () => string;
  nowMs?: () => number;
}

export interface FeedContext {
  mode: FeedHostMode;
  clock?: FeedClock;
  git?: Record<string, unknown>;
  github?: Record<string, unknown>;
  roots: string[];
  signal?: AbortSignal;
}

export interface FeedProvider {
  descriptor(): FeedDescriptor;
  snapshot(sourceId: string, ctx: FeedContext): Promise<FeedPage>;
  page(sourceId: string, query: FeedQuery, ctx: FeedContext): Promise<FeedPage>;
  watch(emit: (change: FeedChange) => void, ctx: FeedContext): () => void;
  commands?: Record<string, never>;
}

export interface FeedStdioIo {
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
}
