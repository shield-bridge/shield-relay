import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TezosToolkit } from '@tezos-x/octez.js';
import { readHead, waitForOperation } from '../src/core/blocks.js';

type Status = string | undefined;

/** A node whose blocks tests can change at any time. Each block lists its operations' results. */
function fakeNode() {
  const node = {
    head: 100,
    blocks: new Map<number, Record<string, Status[]>>(),
    requests: [] as string[],
    onRequest: (_name: string): void => undefined,
    client: undefined as unknown as TezosToolkit,
  };
  const request = async <T>(name: string, value: () => T): Promise<T> => {
    node.requests.push(name);
    node.onRequest(name);
    return value();
  };
  node.client = {
    rpc: {
      getBlockHeader: () =>
        request('header', () => ({ hash: `B${node.head}`, level: node.head, timestamp: '2026-12-01T00:00:00Z' })),
      getBlock: ({ block }: { block: string }) =>
        request(`block ${block}`, () => {
          if (Number(block) > node.head) throw Object.assign(new Error('404'), { status: 404 });
          const ops = Object.entries(node.blocks.get(Number(block)) ?? {}).map(([hash, results]) => ({
            hash,
            contents: results.map((status) => ({ metadata: status ? { operation_result: { status } } : undefined })),
          }));
          return { operations: [[{ hash: 'op' }], [], [], ops] };
        }),
    },
  } as unknown as TezosToolkit;
  return node;
}

describe('waitForOperation', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  /** Start waiting. `result` is set once it finishes. */
  function wait(node: ReturnType<typeof fakeNode>, confirmations = 1) {
    const wait: { result?: unknown } = {};
    waitForOperation(node.client, 'op', confirmations).then(
      (op) => { wait.result = op; },
      (e: Error) => { wait.result = e; },
    );
    return wait;
  }
  const run = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  it('finds one that’s already in a block, without waiting', async () => {
    for (const age of [0, 1, 2]) {
      const node = fakeNode();
      node.blocks.set(100 - age, { op: ['applied'] });
      const w = wait(node);
      await run(0);
      expect(w.result).toMatchObject({ hash: 'op', level: 100 - age, applied: true });
      expect(node.requests.length).toBeLessThanOrEqual(4);
    }
  });

  it('checks each new block once, even when several arrive together', async () => {
    const node = fakeNode();
    const w = wait(node);
    await run(6000);
    node.head = 103;
    node.blocks.set(102, { other: ['applied'], op: ['applied', 'applied'] });
    await run(2000);
    expect(w.result).toMatchObject({ level: 102, applied: true, contents: [{}, {}] });
    expect(node.requests.filter((r) => r !== 'header')).toEqual([98, 99, 100, 101, 102].map((n) => `block ${n}`));
  });

  it('reports one that was included but failed, or only partly applied', async () => {
    for (const results of [['failed'], ['backtracked', 'failed', 'skipped'], ['applied', 'failed']]) {
      const node = fakeNode();
      node.blocks.set(100, { op: results });
      const w = wait(node);
      await run(0);
      expect(w.result).toMatchObject({ level: 100, applied: false });
    }
  });

  it('waits for the number of confirmations', async () => {
    const node = fakeNode();
    node.blocks.set(100, { op: ['applied'] });
    const w = wait(node, 3);
    await run(10_000);
    node.head = 101;
    await run(10_000);
    expect(w.result).toBeUndefined();
    node.head = 102;
    await run(2000);
    expect(w.result).toMatchObject({ level: 100 });
  });

  it('follows it if a reorg moves it, or drops it until later', async () => {
    for (const newLevel of [101, 105]) {
      const node = fakeNode();
      node.blocks.set(100, { op: ['applied'] });
      const w = wait(node, 2);
      await run(2000);
      node.blocks.delete(100);
      node.head = 101;
      if (newLevel === 101) node.blocks.set(101, { op: ['failed'] });
      await run(4000);
      expect(w.result).toBeUndefined();
      node.head = newLevel + 1;
      node.blocks.set(newLevel, { op: ['failed'] });
      await run(2000);
      expect(w.result).toMatchObject({ level: newLevel, applied: false });
    }
  });

  it('keeps going after errors, and doesn’t skip a block because of one', async () => {
    const node = fakeNode();
    let failing = true;
    node.onRequest = (name) => { if (failing && (name === 'block 100' || node.requests.length % 2)) throw new Error('HTTP 503'); };
    node.blocks.set(100, { op: ['applied'] });
    const w = wait(node);
    await run(30_000);
    expect(w.result).toBeUndefined();
    node.head = 110;
    failing = false;
    await run(2000);
    expect(w.result).toMatchObject({ level: 100, applied: true });
  });

  it('never guesses a missing result', async () => {
    for (const results of [[undefined], ['applied', undefined], []] as Status[][]) {
      const node = fakeNode();
      node.blocks.set(100, { op: results });
      const w = wait(node);
      await run(10_000);
      expect(w.result).toBeUndefined();
      node.blocks.set(100, { op: ['applied'] });
      await run(2000);
      expect(w.result).toMatchObject({ level: 100, applied: true });
    }
  });

  it('gives up after 3 minutes', async () => {
    const node = fakeNode();
    const w = wait(node);
    await run(178_000);
    expect(w.result).toBeUndefined();
    await run(4000);
    expect(w.result).toMatchObject({ message: 'Operation op wasn\'t confirmed within 3 minutes.' });
  });
});

describe('readHead', () => {
  it('reads the newest block, unless it’s older than one we’ve seen', async () => {
    const node = fakeNode();
    const head = { hash: 'B100', level: 100, time: Date.parse('2026-12-01T00:00:00Z') };
    expect(await readHead(node.client)).toEqual(head);
    expect(await readHead(node.client, 100)).toEqual(head);
    await expect(readHead(node.client, 101)).rejects.toThrow('behind');
  });
});
