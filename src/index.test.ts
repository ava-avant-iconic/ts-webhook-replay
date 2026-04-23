import {
  WebhookReplay,
  MemoryStorageAdapter,
  type WebhookPayload,
  type StorageAdapter,
  type ReplayFetchFn,
} from './index';

// ─── Helpers ────────────────────────────────────────────────────────

function makePayload(overrides: Partial<WebhookPayload> = {}): WebhookPayload {
  return {
    id: 'whr_test_1',
    method: 'POST',
    url: 'https://api.example.com/webhook',
    headers: [{ name: 'Content-Type', value: 'application/json' }],
    body: { event: 'test' },
    capturedAt: new Date().toISOString(),
    tag: 'test',
    ...overrides,
  };
}

const mockFetchFn: ReplayFetchFn = async (url, method) => ({
  status: 200,
  headers: { 'x-replayed': 'true' },
  body: { ok: true, url, method },
});

// ─── MemoryStorageAdapter Tests ─────────────────────────────────────

describe('MemoryStorageAdapter', () => {
  let adapter: MemoryStorageAdapter;

  beforeEach(() => {
    adapter = new MemoryStorageAdapter();
  });

  test('stores and retrieves a payload', async () => {
    const payload = makePayload();
    const id = await adapter.store(payload);
    expect(id).toBe(payload.id);
    const retrieved = await adapter.get(id);
    expect(retrieved).toEqual(payload);
  });

  test('returns undefined for non-existent ID', async () => {
    const result = await adapter.get('does-not-exist');
    expect(result).toBeUndefined();
  });

  test('queries payloads by method', async () => {
    await adapter.store(makePayload({ id: '1', method: 'POST' }));
    await adapter.store(makePayload({ id: '2', method: 'GET' }));
    await adapter.store(makePayload({ id: '3', method: 'POST' }));

    const results = await adapter.query({ method: 'POST' });
    expect(results).toHaveLength(2);
    expect(results.every((p) => p.method === 'POST')).toBe(true);
  });

  test('queries payloads by URL substring', async () => {
    await adapter.store(makePayload({ id: '1', url: 'https://api.example.com/users' }));
    await adapter.store(makePayload({ id: '2', url: 'https://api.example.com/orders' }));
    await adapter.store(makePayload({ id: '3', url: 'https://other.com/hook' }));

    const results = await adapter.query({ urlContains: 'example.com/users' });
    expect(results).toHaveLength(1);
    expect(results[0]!.id).toBe('1');
  });

  test('queries payloads by tag', async () => {
    await adapter.store(makePayload({ id: '1', tag: 'production' }));
    await adapter.store(makePayload({ id: '2', tag: 'staging' }));
    await adapter.store(makePayload({ id: '3', tag: 'production' }));

    const results = await adapter.query({ tag: 'production' });
    expect(results).toHaveLength(2);
  });

  test('queries payloads by time range', async () => {
    await adapter.store(makePayload({ id: '1', capturedAt: '2024-01-01T00:00:00.000Z' }));
    await adapter.store(makePayload({ id: '2', capturedAt: '2024-06-15T12:00:00.000Z' }));
    await adapter.store(makePayload({ id: '3', capturedAt: '2024-12-31T23:59:59.000Z' }));

    const results = await adapter.query({
      since: '2024-03-01T00:00:00.000Z',
      until: '2024-09-01T00:00:00.000Z',
    });
    expect(results).toHaveLength(1);
    expect(results[0]!.id).toBe('2');
  });

  test('returns all payloads sorted by date with empty filter', async () => {
    await adapter.store(makePayload({ id: '2', capturedAt: '2024-06-15T00:00:00.000Z' }));
    await adapter.store(makePayload({ id: '1', capturedAt: '2024-01-01T00:00:00.000Z' }));
    await adapter.store(makePayload({ id: '3', capturedAt: '2024-12-31T00:00:00.000Z' }));

    const results = await adapter.query({});
    expect(results.map((p) => p.id)).toEqual(['1', '2', '3']);
  });

  test('deletes a payload', async () => {
    await adapter.store(makePayload({ id: '1' }));
    const deleted = await adapter.delete('1');
    expect(deleted).toBe(true);
    expect(await adapter.get('1')).toBeUndefined();
  });

  test('returns false when deleting non-existent ID', async () => {
    const deleted = await adapter.delete('nope');
    expect(deleted).toBe(false);
  });

  test('clears all payloads and returns count', async () => {
    await adapter.store(makePayload({ id: '1' }));
    await adapter.store(makePayload({ id: '2' }));
    await adapter.store(makePayload({ id: '3' }));
    const cleared = await adapter.clear();
    expect(cleared).toBe(3);
    expect(await adapter.count()).toBe(0);
  });

  test('count returns correct number', async () => {
    expect(await adapter.count()).toBe(0);
    await adapter.store(makePayload({ id: '1' }));
    expect(await adapter.count()).toBe(1);
    await adapter.store(makePayload({ id: '2' }));
    expect(await adapter.count()).toBe(2);
  });
});

// ─── WebhookReplay Tests ────────────────────────────────────────────

describe('WebhookReplay', () => {
  let replayer: WebhookReplay;

  beforeEach(() => {
    replayer = new WebhookReplay();
  });

  test('captures a webhook and returns an ID', async () => {
    const id = await replayer.capture({
      method: 'POST',
      url: 'https://api.example.com/webhook',
      headers: [{ name: 'Content-Type', value: 'application/json' }],
      body: { event: 'user.created', data: { id: 123 } },
    });
    expect(id).toMatch(/^whr_/);
  });

  test('retrieves a captured payload by ID', async () => {
    const id = await replayer.capture({
      method: 'POST',
      url: 'https://api.example.com/hook',
      headers: [],
      body: { test: true },
      tag: 'unit-test',
    });
    const payload = await replayer.get(id);
    expect(payload).toBeDefined();
    expect(payload!.method).toBe('POST');
    expect(payload!.body).toEqual({ test: true });
    expect(payload!.tag).toBe('unit-test');
  });

  test('returns undefined for non-existent ID', async () => {
    const payload = await replayer.get('nope');
    expect(payload).toBeUndefined();
  });

  test('applies default tag from config', async () => {
    const r = new WebhookReplay({ defaultTag: 'auto' });
    const id = await r.capture({
      method: 'GET',
      url: 'https://example.com',
      headers: [],
      body: null,
    });
    const payload = await r.get(id);
    expect(payload!.tag).toBe('auto');
  });

  test('replays a payload without fetch function', async () => {
    const id = await replayer.capture({
      method: 'POST',
      url: 'https://api.example.com/hook',
      headers: [{ name: 'X-Sig', value: 'abc123' }],
      body: { hello: 'world' },
    });
    const result = await replayer.replay(id);
    expect(result.payload.id).toBe(id);
    expect(result.response).toBeUndefined();
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  test('replays a payload with fetch function', async () => {
    const id = await replayer.capture({
      method: 'POST',
      url: 'https://api.example.com/hook',
      headers: [],
      body: { data: 42 },
    });
    const result = await replayer.replay(id, mockFetchFn);
    expect(result.response).toBeDefined();
    expect(result.response!.status).toBe(200);
    expect(result.response!.body).toEqual({
      ok: true,
      url: 'https://api.example.com/hook',
      method: 'POST',
    });
  });

  test('replays with URL override', async () => {
    const id = await replayer.capture({
      method: 'POST',
      url: 'https://original.com/hook',
      headers: [],
      body: {},
    });
    const result = await replayer.replay(id, mockFetchFn, 'https://staging.com/hook');
    expect(result.response!.body).toEqual(
      expect.objectContaining({ url: 'https://staging.com/hook' }),
    );
  });

  test('throws when replaying non-existent payload', async () => {
    await expect(replayer.replay('nope')).rejects.toThrow('Payload not found: nope');
  });

  test('handles fetch errors gracefully', async () => {
    const id = await replayer.capture({
      method: 'POST',
      url: 'https://api.example.com/hook',
      headers: [],
      body: {},
    });
    const failingFetch: ReplayFetchFn = async () => {
      throw new Error('Connection refused');
    };
    const result = await replayer.replay(id, failingFetch);
    expect(result.error).toBeDefined();
    expect(result.error!.message).toBe('Connection refused');
  });

  test('queries payloads', async () => {
    await replayer.capture({ method: 'POST', url: 'https://a.com/hook', headers: [], body: {} });
    await replayer.capture({ method: 'GET', url: 'https://b.com/hook', headers: [], body: null });
    await replayer.capture({ method: 'POST', url: 'https://c.com/hook', headers: [], body: {} });

    const posts = await replayer.query({ method: 'POST' });
    expect(posts).toHaveLength(2);

    const all = await replayer.query({});
    expect(all).toHaveLength(3);
  });

  test('replayAll replays all matching payloads', async () => {
    await replayer.capture({ method: 'POST', url: 'https://a.com', headers: [], body: { a: 1 }, tag: 'batch' });
    await replayer.capture({ method: 'POST', url: 'https://b.com', headers: [], body: { b: 2 }, tag: 'batch' });
    await replayer.capture({ method: 'GET', url: 'https://c.com', headers: [], body: null });

    const results = await replayer.replayAll(mockFetchFn, { tag: 'batch' });
    expect(results).toHaveLength(2);
    expect(results.every((r) => r.response!.status === 200)).toBe(true);
  });

  test('deletes a payload', async () => {
    const id = await replayer.capture({
      method: 'POST', url: 'https://example.com', headers: [], body: {},
    });
    const deleted = await replayer.delete(id);
    expect(deleted).toBe(true);
    expect(await replayer.get(id)).toBeUndefined();
  });

  test('clears all payloads', async () => {
    await replayer.capture({ method: 'POST', url: 'https://a.com', headers: [], body: {} });
    await replayer.capture({ method: 'POST', url: 'https://b.com', headers: [], body: {} });
    const cleared = await replayer.clear();
    expect(cleared).toBe(2);
    const all = await replayer.query({});
    expect(all).toHaveLength(0);
  });

  test('computes stats', async () => {
    await replayer.capture({ method: 'POST', url: 'https://a.com', headers: [], body: {}, tag: 'prod' });
    await replayer.capture({ method: 'GET', url: 'https://b.com', headers: [], body: null, tag: 'prod' });
    await replayer.capture({ method: 'POST', url: 'https://c.com', headers: [], body: {}, tag: 'staging' });

    const stats = await replayer.stats();
    expect(stats.totalCaptures).toBe(3);
    expect(stats.methodCounts.POST).toBe(2);
    expect(stats.methodCounts.GET).toBe(1);
    expect(stats.tagCounts['prod']).toBe(2);
    expect(stats.tagCounts['staging']).toBe(1);
    expect(stats.oldestCapture).toBeDefined();
    expect(stats.newestCapture).toBeDefined();
  });

  test('exportJson and importJson round-trip', async () => {
    await replayer.capture({ method: 'POST', url: 'https://a.com', headers: [], body: { x: 1 }, tag: 'export-test' });
    await replayer.capture({ method: 'GET', url: 'https://b.com', headers: [], body: null });

    const json = await replayer.exportJson();
    const parsed = JSON.parse(json);
    expect(parsed).toHaveLength(2);

    // Clear and re-import
    await replayer.clear();
    const imported = await replayer.importJson(json);
    expect(imported).toBe(2);

    const all = await replayer.query({});
    expect(all).toHaveLength(2);
  });
});

// ─── Max Payloads Limit Tests ───────────────────────────────────────

describe('maxPayloads limit', () => {
  test('evicts oldest payloads when limit is exceeded', async () => {
    const r = new WebhookReplay({ maxPayloads: 2 });
    const id1 = await r.capture({ method: 'POST', url: 'https://a.com', headers: [], body: { n: 1 } });
    const id2 = await r.capture({ method: 'POST', url: 'https://b.com', headers: [], body: { n: 2 } });
    // Exceeds limit — id1 should be evicted
    await r.capture({ method: 'POST', url: 'https://c.com', headers: [], body: { n: 3 } });

    expect(await r.get(id1)).toBeUndefined();
    expect(await r.get(id2)).toBeDefined();
    const all = await r.query({});
    expect(all).toHaveLength(2);
  });

  test('does not limit when maxPayloads is 0', async () => {
    const r = new WebhookReplay({ maxPayloads: 0 });
    for (let i = 0; i < 10; i++) {
      await r.capture({ method: 'POST', url: `https://example.com/${i}`, headers: [], body: {} });
    }
    const all = await r.query({});
    expect(all).toHaveLength(10);
  });
});

// ─── Custom Storage Adapter Tests ───────────────────────────────────

describe('custom storage adapter', () => {
  test('uses injected storage adapter', async () => {
    const customAdapter: StorageAdapter = {
      store: jest.fn().mockResolvedValue('custom-id'),
      get: jest.fn().mockResolvedValue(makePayload({ id: 'custom-id' })),
      query: jest.fn().mockResolvedValue([]),
      delete: jest.fn().mockResolvedValue(true),
      clear: jest.fn().mockResolvedValue(0),
      count: jest.fn().mockResolvedValue(1),
    };

    const r = new WebhookReplay({ storage: customAdapter });
    const id = await r.capture({
      method: 'POST',
      url: 'https://example.com',
      headers: [],
      body: {},
    });

    expect(id).toBe('custom-id');
    expect(customAdapter.store).toHaveBeenCalledTimes(1);
  });
});
