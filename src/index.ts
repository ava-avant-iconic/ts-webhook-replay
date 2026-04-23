/**
 * ts-webhook-replay
 * Capture, store, and replay webhook payloads for deterministic testing.
 */

// ─── Type Interfaces ────────────────────────────────────────────────

/** HTTP methods supported for webhook capture */
export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** A single webhook header entry */
export interface WebhookHeader {
  readonly name: string;
  readonly value: string;
}

/** Represents a captured webhook payload */
export interface WebhookPayload {
  /** Unique identifier for this capture */
  readonly id: string;
  /** HTTP method of the original request */
  readonly method: HttpMethod;
  /** URL the webhook was sent to */
  readonly url: string;
  /** Request headers */
  readonly headers: ReadonlyArray<WebhookHeader>;
  /** Request body (parsed JSON or raw string) */
  readonly body: unknown;
  /** ISO 8601 timestamp of when the webhook was captured */
  readonly capturedAt: string;
  /** Optional tag for grouping related captures */
  readonly tag?: string;
}

/** Filter options for querying stored payloads */
export interface PayloadFilter {
  /** Filter by HTTP method */
  method?: HttpMethod;
  /** Filter by URL substring match */
  urlContains?: string;
  /** Filter by tag */
  tag?: string;
  /** Only return payloads captured after this ISO timestamp */
  since?: string;
  /** Only return payloads captured before this ISO timestamp */
  until?: string;
}

/** Configuration for the WebhookReplay instance */
export interface WebhookReplayConfig {
  /** Storage adapter to use. Defaults to MemoryStorageAdapter */
  storage?: StorageAdapter;
  /** Optional tag to auto-apply to all captures */
  defaultTag?: string;
  /** Max number of payloads to keep (oldest evicted first). 0 = unlimited */
  maxPayloads?: number;
}

/** Result of a replay operation */
export interface ReplayResult {
  /** The replayed payload */
  readonly payload: WebhookPayload;
  /** Response from the target (if a fetch function was provided) */
  readonly response?: {
    readonly status: number;
    readonly headers: Record<string, string>;
    readonly body: unknown;
  };
  /** Duration of the replay in milliseconds */
  readonly durationMs: number;
  /** Any error that occurred during replay */
  readonly error?: Error;
}

/** Stats about the current capture store */
export interface CaptureStats {
  readonly totalCaptures: number;
  readonly methodCounts: Record<HttpMethod, number>;
  readonly tagCounts: Record<string, number>;
  readonly oldestCapture?: string;
  readonly newestCapture?: string;
}

// ─── Storage Adapter Interface ──────────────────────────────────────

/**
 * Pluggable storage adapter interface.
 * Implement this to store webhook payloads in any backend.
 */
export interface StorageAdapter {
  /** Store a payload. Returns the stored payload's ID. */
  store(payload: WebhookPayload): Promise<string>;

  /** Retrieve a payload by ID. Returns undefined if not found. */
  get(id: string): Promise<WebhookPayload | undefined>;

  /** Query payloads matching the given filter. */
  query(filter: PayloadFilter): Promise<ReadonlyArray<WebhookPayload>>;

  /** Delete a specific payload by ID. Returns true if deleted. */
  delete(id: string): Promise<boolean>;

  /** Delete all stored payloads. Returns the count of deleted items. */
  clear(): Promise<number>;

  /** Return total number of stored payloads. */
  count(): Promise<number>;
}

// ─── In-Memory Storage Adapter ──────────────────────────────────────

/** Default in-memory storage adapter */
export class MemoryStorageAdapter implements StorageAdapter {
  private readonly entries = new Map<string, WebhookPayload>();

  async store(payload: WebhookPayload): Promise<string> {
    this.entries.set(payload.id, payload);
    return payload.id;
  }

  async get(id: string): Promise<WebhookPayload | undefined> {
    return this.entries.get(id);
  }

  async query(filter: PayloadFilter): Promise<ReadonlyArray<WebhookPayload>> {
    const results: WebhookPayload[] = [];
    for (const payload of this.entries.values()) {
      if (filter.method && payload.method !== filter.method) continue;
      if (filter.urlContains && !payload.url.includes(filter.urlContains)) continue;
      if (filter.tag && payload.tag !== filter.tag) continue;
      if (filter.since && payload.capturedAt < filter.since) continue;
      if (filter.until && payload.capturedAt > filter.until) continue;
      results.push(payload);
    }
    return results.sort(
      (a, b) => a.capturedAt.localeCompare(b.capturedAt),
    );
  }

  async delete(id: string): Promise<boolean> {
    return this.entries.delete(id);
  }

  async clear(): Promise<number> {
    const count = this.entries.size;
    this.entries.clear();
    return count;
  }

  async count(): Promise<number> {
    return this.entries.size;
  }
}

// ─── Fetch Function Type ────────────────────────────────────────────

/** Function signature for replaying a webhook to a target */
export type ReplayFetchFn = (
  url: string,
  method: HttpMethod,
  headers: ReadonlyArray<WebhookHeader>,
  body: unknown,
) => Promise<{ status: number; headers: Record<string, string>; body: unknown }>;

// ─── WebhookReplay Main Class ───────────────────────────────────────

/**
 * Main class for capturing, storing, and replaying webhook payloads.
 *
 * @example
 * ```typescript
 * const replayer = new WebhookReplay();
 *
 * // Capture an incoming webhook
 * const id = await replayer.capture({
 *   method: 'POST',
 *   url: 'https://api.example.com/webhook',
 *   headers: [{ name: 'Content-Type', value: 'application/json' }],
 *   body: { event: 'user.created', data: { id: 123 } },
 * });
 *
 * // Replay it later
 * const result = await replayer.replay(id, fetchFn);
 * ```
 */
export class WebhookReplay {
  private readonly storage: StorageAdapter;
  private readonly defaultTag?: string;
  private readonly maxPayloads: number;
  private idCounter = 0;

  constructor(config: WebhookReplayConfig = {}) {
    this.storage = config.storage ?? new MemoryStorageAdapter();
    this.defaultTag = config.defaultTag;
    this.maxPayloads = config.maxPayloads ?? 0;
  }

  /**
   * Generate a unique ID for a payload.
   */
  private generateId(): string {
    this.idCounter += 1;
    const timestamp = Date.now().toString(36);
    const counter = this.idCounter.toString(36);
    return `whr_${timestamp}_${counter}`;
  }

  /**
   * Enforce the maxPayloads limit by evicting the oldest entries.
   */
  private async enforceLimit(): Promise<void> {
    if (this.maxPayloads <= 0) return;
    const count = await this.storage.count();
    if (count < this.maxPayloads) return;

    const all = await this.storage.query({});
    const excess = count - this.maxPayloads;
    for (let i = 0; i < excess; i++) {
      if (all[i]) {
        await this.storage.delete(all[i].id);
      }
    }
  }

  /**
   * Capture a webhook payload and store it.
   */
  async capture(input: {
    method: HttpMethod;
    url: string;
    headers: ReadonlyArray<WebhookHeader>;
    body: unknown;
    tag?: string;
  }): Promise<string> {
    const payload: WebhookPayload = {
      id: this.generateId(),
      method: input.method,
      url: input.url,
      headers: input.headers,
      body: input.body,
      capturedAt: new Date().toISOString(),
      tag: input.tag ?? this.defaultTag,
    };

    const id = await this.storage.store(payload);
    await this.enforceLimit();
    return id;
  }

  /**
   * Retrieve a stored payload by ID.
   */
  async get(id: string): Promise<WebhookPayload | undefined> {
    return this.storage.get(id);
  }

  /**
   * Query stored payloads using filter criteria.
   */
  async query(filter: PayloadFilter = {}): Promise<ReadonlyArray<WebhookPayload>> {
    return this.storage.query(filter);
  }

  /**
   * Replay a stored payload to a target using the provided fetch function.
   * If no fetchFn is provided, only returns the payload without making a request.
   */
  async replay(
    id: string,
    fetchFn?: ReplayFetchFn,
    urlOverride?: string,
  ): Promise<ReplayResult> {
    const payload = await this.storage.get(id);
    if (!payload) {
      throw new Error(`Payload not found: ${id}`);
    }

    const startTime = Date.now();

    if (!fetchFn) {
      return {
        payload,
        durationMs: Date.now() - startTime,
      };
    }

    try {
      const targetUrl = urlOverride ?? payload.url;
      const response = await fetchFn(targetUrl, payload.method, payload.headers, payload.body);
      return {
        payload,
        response,
        durationMs: Date.now() - startTime,
      };
    } catch (err) {
      return {
        payload,
        durationMs: Date.now() - startTime,
        error: err instanceof Error ? err : new Error(String(err)),
      };
    }
  }

  /**
   * Replay all payloads matching a filter, in order.
   */
  async replayAll(
    fetchFn: ReplayFetchFn,
    filter: PayloadFilter = {},
    urlOverride?: string,
  ): Promise<ReadonlyArray<ReplayResult>> {
    const payloads = await this.storage.query(filter);
    const results: ReplayResult[] = [];
    for (const payload of payloads) {
      const result = await this.replay(payload.id, fetchFn, urlOverride);
      results.push(result);
    }
    return results;
  }

  /**
   * Delete a stored payload by ID.
   */
  async delete(id: string): Promise<boolean> {
    return this.storage.delete(id);
  }

  /**
   * Clear all stored payloads.
   */
  async clear(): Promise<number> {
    return this.storage.clear();
  }

  /**
   * Get stats about the current capture store.
   */
  async stats(): Promise<CaptureStats> {
    const all = await this.storage.query({});
    const methodCounts: Record<HttpMethod, number> = {
      GET: 0, POST: 0, PUT: 0, PATCH: 0, DELETE: 0,
    };
    const tagCounts: Record<string, number> = {};

    let oldest: string | undefined;
    let newest: string | undefined;

    for (const p of all) {
      methodCounts[p.method] = (methodCounts[p.method] ?? 0) + 1;
      if (p.tag) {
        tagCounts[p.tag] = (tagCounts[p.tag] ?? 0) + 1;
      }
      if (!oldest || p.capturedAt < oldest) oldest = p.capturedAt;
      if (!newest || p.capturedAt > newest) newest = p.capturedAt;
    }

    return {
      totalCaptures: all.length,
      methodCounts,
      tagCounts,
      oldestCapture: oldest,
      newestCapture: newest,
    };
  }

  /**
   * Export all stored payloads as a JSON string (useful for fixtures).
   */
  async exportJson(): Promise<string> {
    const all = await this.storage.query({});
    return JSON.stringify(all, null, 2);
  }

  /**
   * Import payloads from a JSON string (e.g., previously exported fixtures).
   */
  async importJson(json: string): Promise<number> {
    const parsed = JSON.parse(json) as WebhookPayload[];
    let imported = 0;
    for (const payload of parsed) {
      await this.storage.store(payload);
      imported += 1;
    }
    await this.enforceLimit();
    return imported;
  }
}
