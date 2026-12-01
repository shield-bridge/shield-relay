import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readHead } from '../src/core/blocks.js';
import { TransactionTooLargeError } from '../src/core/broadcast.js';
import { isRejectedAt, isTransactionRejected, paymentState, transactionStates } from '../src/core/outcome.js';
import type { ContractParams } from '../src/core/types.js';
import { contractRejection, FakeChain, fakeFetch, FEE_MUTEZ, saplingTx, TOKEN_SET, XTZ_SET } from './fakeChain.js';

beforeAll(() => { vi.stubGlobal('fetch', fakeFetch); });
afterAll(() => { vi.unstubAllGlobals(); });

const FACTORY = 'KT1Factory';
/** 32 bytes of hex, different for each n. */
const id = (n: number): string => n.toString(16).padStart(4, '0').repeat(16);
let nextId = 1;
/** A new transaction that spends its own note and creates one output. */
const tx = (opts: Partial<Parameters<typeof saplingTx>[0]> = {}): string => {
  const n = nextId++;
  return saplingTx({ nullifiers: [id(n)], outputs: [id(n + 30_000)], boundData: id(n), ...opts });
};
const xtz = (...txns: string[]) => ({ set: XTZ_SET, txns });
const token = (...txns: string[]) => ({ set: TOKEN_SET, txns });

const payment = async (chain: FakeChain, txn: string) =>
  paymentState(chain.client(), FACTORY, { txns: [txn] }, chain.worker, await readHead(chain.client()));
const states = async (chain: FakeChain, body: ContractParams | ContractParams[]) =>
  transactionStates(chain.client(), FACTORY, body, await readHead(chain.client()));
const state = async (chain: FakeChain, txn: string) => (await states(chain, { txns: [txn] }))[0];

describe('paymentState', () => {
  const applied = { state: 'applied', receivedMutez: BigInt(FEE_MUTEZ) };
  const open = { state: 'open', receivedMutez: 0n };
  const dead = { state: 'dead', receivedMutez: 0n };

  it('is open until these exact bytes are applied, whoever sends them', async () => {
    for (const copy of [[], [tx()]]) {
      for (const viaContract of [false, true]) {
        const chain = new FakeChain();
        const ours = tx();
        expect(await payment(chain, ours)).toEqual(open);
        chain.fromSomeoneElse([xtz(ours, ...copy)], { viaContract });
        const { state: found, receivedMutez } = await payment(chain, ours.toUpperCase());
        expect(found).toBe('applied');
        expect(receivedMutez).toBe(BigInt(FEE_MUTEZ * (1 + copy.length)));
      }
    }
  });

  it('finds it however long ago it was, with few requests and little data', async () => {
    for (const [before, after] of [[0, 0], [0, 1], [3, 7], [40, 500], [9, 2_000_000]] as const) {
      const chain = new FakeChain();
      const ours = tx();
      chain.fromSomeoneElse([xtz(tx())]);
      chain.pass(before);
      chain.fromSomeoneElse([xtz(ours)]);
      chain.pass(after);
      chain.fromSomeoneElse([xtz(tx())]);
      let requests = 0;
      chain.onRequest = () => { requests++; };
      expect(await payment(chain, ours)).toEqual(applied);
      expect(requests).toBeLessThan(after < 10 ? 15 : 60);
    }
  });

  it('isn’t affected by the worker’s counter', async () => {
    const chain = new FakeChain();
    const ours = tx();
    for (let i = 0; i < 30; i++) chain.registryCommand();
    expect(await payment(chain, ours)).toEqual(open);
  });

  it('is dead if a different transaction spent its note, even with the same outputs', async () => {
    const chain = new FakeChain();
    const outputs = [id(50_000)];
    chain.fromSomeoneElse([xtz(tx({ nullifiers: [id(50_001)], outputs }))]);
    expect(await payment(chain, tx({ nullifiers: [id(50_001)], outputs }))).toEqual(dead);
    expect(await payment(chain, tx({ nullifiers: [id(50_002), id(50_001)] }))).toEqual(dead);
  });

  it('can’t be faked: not with outputs that already exist, or hidden in other data', async () => {
    const outputs = [id(51_000)];
    const ours = tx({ nullifiers: [id(51_001)], outputs });
    const json = Buffer.from(JSON.stringify([{ bytes: ours }])).toString('hex');
    for (const boundData of [ours, json]) {
      const chain = new FakeChain();
      chain.fromSomeoneElse([xtz(tx({ outputs, boundData }))]);
      expect(await payment(chain, ours)).toEqual(open);
      chain.fromSomeoneElse([xtz(tx({ nullifiers: [id(51_001)], outputs, boundData }))]);
      expect(await payment(chain, ours)).toEqual(dead);
    }
  });

  it('only counts calls to the XTZ set that applied', async () => {
    const chain = new FakeChain();
    const ours = tx();
    chain.fromSomeoneElse([token(ours)]);
    expect(await payment(chain, ours)).toEqual(open);
    chain.failsInBlock = () => true;
    chain.fromSomeoneElse([xtz(ours)]);
    chain.fromSomeoneElse([xtz(ours)], { viaContract: true });
    expect(await payment(chain, ours)).toEqual(open);
  });

  it('doesn’t count what the worker got from other parts of the same operation', async () => {
    const chain = new FakeChain();
    const [ours, other] = [tx(), tx()];
    chain.pays = (t) => (t === ours ? 1 : FEE_MUTEZ);
    chain.fromSomeoneElse([xtz(other), xtz(ours)]);
    expect(await payment(chain, ours)).toEqual({ state: 'applied', receivedMutez: 1n });
  });

  it('isn’t fooled by other calls in the block where its note was spent', async () => {
    const setups: [string, (chain: FakeChain, ours: string) => void][] = [
      ['ours failed first', (chain, ours) => {
        chain.failsInBlock = (t) => t === ours;
        chain.fromSomeoneElse([xtz(ours)]);
      }],
      ['a contract’s call with ours failed first', (chain, ours) => {
        chain.failsInBlock = (t) => t === ours;
        chain.fromSomeoneElse([xtz(ours)], { viaContract: true });
      }],
      ['ours went to a different contract', (chain, ours) => chain.fromSomeoneElse([{ set: 'KT1Decoy', txns: [ours] }])],
      ['a contract sent ours to a different one', (chain, ours) => {
        chain.fromSomeoneElse([{ set: 'KT1Decoy', txns: [ours] }], { viaContract: true });
      }],
    ];
    for (const [name, setup] of setups) {
      const chain = new FakeChain();
      const ours = tx({ nullifiers: [id(64_000)], outputs: [] });
      setup(chain, ours);
      chain.fromSomeoneElse([xtz(tx({ nullifiers: [id(64_000)] }))], { sameBlock: true });
      expect(await payment(chain, ours), name).toEqual(dead);
      expect((await states(chain, { txns: [ours] }))[0], name).toBe('dead');
    }
  });

  it('works on a node that has dropped old blocks, but never guesses what they held', async () => {
    for (const droppedStatus of [404, 410]) {
      const chain = new FakeChain();
      const ours = tx();
      chain.pass(5000);
      chain.droppedStatus = droppedStatus;
      chain.oldestLevel = chain.level - 3;
      chain.fromSomeoneElse([xtz(ours)]);
      chain.pass(60);
      expect(await payment(chain, ours)).toEqual(applied);
      chain.oldestLevel = chain.level - 50; // now it's dropped the block we need
      await expect(payment(chain, ours)).rejects.toThrow('can\'t show');
      chain.fromSomeoneElse([xtz(tx())]); // even with another call in the first block it has
      chain.oldestLevel = chain.level;
      await expect(payment(chain, ours)).rejects.toThrow('can\'t show');
    }
  });

  it('throws if the node can’t answer, or its answers don’t agree', async () => {
    for (const name of ['readSet', 'getBlock']) {
      const chain = new FakeChain();
      const ours = tx();
      chain.fromSomeoneElse([xtz(ours)]);
      chain.pass(2);
      chain.onRequest = (request) => { if (request === name) throw new Error('HTTP 503'); };
      await expect(payment(chain, ours), name).rejects.toThrow('HTTP 503');
    }
    const chain = new FakeChain();
    const ours = tx();
    chain.fromSomeoneElse([xtz(ours)]);
    chain.droppedStatus = 500;
    chain.oldestLevel = chain.level; // an error part-way through isn't mistaken for a dropped block
    await expect(payment(chain, ours)).rejects.toThrow('HTTP 500');
    chain.oldestLevel = 0;
    chain.onRequest = (request) => { if (request === 'getBlock') chain.reorg('op-other-1000', 'nextBlock'); };
    await expect(payment(chain, ours)).rejects.toThrow('can\'t show');
  });

  it('throws if it can’t be followed', async () => {
    const chain = new FakeChain();
    for (const bad of ['abcd', tx({ nullifiers: [] })]) await expect(payment(chain, bad)).rejects.toThrow('followed');
    const head = await readHead(chain.client());
    const two = paymentState(chain.client(), FACTORY, { txns: [tx(), tx()] }, chain.worker, head);
    await expect(two).rejects.toThrow('one transaction');
  });
});

describe('transactionStates', () => {
  /** A normal transaction, and one that uses its notes exactly, so it has no outputs. */
  const kinds = [{}, { outputs: [] }];

  it('is open until it’s applied, whoever sends it and however', async () => {
    for (const kind of kinds) {
      for (const viaContract of [false, true]) {
        const chain = new FakeChain();
        const ours = tx(kind);
        chain.fromSomeoneElse([xtz(tx())]);
        expect(await state(chain, ours)).toBe('open');
        chain.fromSomeoneElse([xtz(tx(), ours)], { viaContract });
        chain.pass(300);
        expect(await state(chain, ours.toUpperCase())).toBe('applied');
      }
    }
  });

  it('is still open if it was included but failed', async () => {
    for (const kind of kinds) {
      const chain = new FakeChain();
      const ours = tx(kind);
      chain.failsInBlock = () => true;
      chain.fromSomeoneElse([xtz(ours)]);
      expect(await state(chain, ours)).toBe('open');
    }
  });

  it('is dead once a different transaction spends any of its notes', async () => {
    for (const kind of kinds) {
      const chain = new FakeChain();
      chain.fromSomeoneElse([xtz(tx({ nullifiers: [id(60_000)] }))]);
      expect(await state(chain, tx({ ...kind, nullifiers: [id(60_000)] }))).toBe('dead');
      expect(await state(chain, tx({ ...kind, nullifiers: [id(60_001), id(60_000)] }))).toBe('dead');
      expect(await state(chain, tx({ ...kind, nullifiers: [id(60_001)] }))).toBe('open');
    }
    // Even if it shares some of its outputs with the one that did.
    const chain = new FakeChain();
    chain.fromSomeoneElse([xtz(tx({ nullifiers: [id(60_002)], outputs: [id(60_003), id(60_004)] }))]);
    expect(await state(chain, tx({ nullifiers: [id(60_002)], outputs: [id(60_003), id(60_005)] }))).toBe('dead');
  });

  it('isn’t applied just because its outputs exist', async () => {
    const chain = new FakeChain();
    chain.fromSomeoneElse([xtz(tx({ outputs: [id(61_000)] }))]);
    expect(await state(chain, tx({ outputs: [id(61_000)] }))).toBe('open');
  });

  it('checks each part of a batch separately, in its own set', async () => {
    const [a, b, c] = [tx(), tx({ outputs: [] }), tx()];
    const batch = [{ txns: [a, b] }, { contract: 'KT1Token', token_id: 0, txns: [c] }];
    const chain = new FakeChain();
    chain.fromSomeoneElse([token(a, b), xtz(c)]); // the wrong sets
    expect(await states(chain, batch)).toEqual(['open', 'open', 'open']);
    chain.fromSomeoneElse([xtz(b)]);
    expect(await states(chain, batch)).toEqual(['open', 'applied', 'open']);
    chain.fromSomeoneElse([xtz(a)]);
    chain.fromSomeoneElse([{ set: TOKEN_SET, txns: [tx({ nullifiers: [id(nextId - 2)] })] }]); // not c's note
    expect(await states(chain, batch)).toEqual(['applied', 'applied', 'open']);
    chain.fromSomeoneElse([token(c)]);
    expect(await states(chain, batch)).toEqual(['applied', 'applied', 'applied']);
  });

  it('doesn’t add parts up: one that applied can’t make up for one that’s dead', async () => {
    const chain = new FakeChain();
    const [a, b] = [tx({ outputs: [id(62_000), id(62_001)] }), tx({ nullifiers: [id(62_002)], outputs: [] })];
    chain.fromSomeoneElse([xtz(a), xtz(tx({ nullifiers: [id(62_002)] }))]);
    expect(await states(chain, { txns: [a, b] })).toEqual(['applied', 'dead']);
  });

  it('reads only what it needs, once for each set', async () => {
    const chain = new FakeChain();
    const [a, b, c] = [tx(), tx(), tx()];
    const body = [{ txns: [a, b] }, { contract: 'KT1Token', token_id: 0, txns: [c] }, { txns: [tx()] }];
    let reads = 0;
    chain.onRequest = (name) => { if (name === 'readSet') reads++; };
    await states(chain, body);
    expect(reads).toBe(2); // the notes spent in each set
    chain.fromSomeoneElse([xtz(a, b)]);
    reads = 0;
    expect(await states(chain, body)).toEqual(['applied', 'applied', 'open', 'open']);
    expect(reads).toBe(3); // and the outputs, in the one set that needs them
  });

  it('with outputs, doesn’t need the node to have old blocks', async () => {
    const chain = new FakeChain();
    const [ours, theirs] = [tx(), tx({ nullifiers: [id(63_000)] })];
    chain.fromSomeoneElse([xtz(ours, theirs)]);
    chain.pass(100);
    chain.oldestLevel = chain.level;
    expect(await state(chain, ours)).toBe('applied');
    expect(await state(chain, tx({ nullifiers: [id(63_000)] }))).toBe('dead');
  });

  it('without outputs, throws instead of guessing if the node can’t show what spent its note', async () => {
    const chain = new FakeChain();
    const ours = tx({ outputs: [] });
    chain.fromSomeoneElse([xtz(ours)]);
    chain.pass(100);
    chain.oldestLevel = chain.level;
    await expect(state(chain, ours)).rejects.toThrow('can\'t show');
  });

  it('checks everything at the block it’s given, even if newer ones arrive', async () => {
    for (const kind of kinds) {
      const chain = new FakeChain();
      const ours = tx(kind);
      const head = await readHead(chain.client());
      chain.fromSomeoneElse([xtz(ours)]);
      const at = (h: typeof head) => transactionStates(chain.client(), FACTORY, { txns: [ours] }, h);
      expect(await at(head)).toEqual(['open']);
      expect(await at(await readHead(chain.client()))).toEqual(['applied']);
      await expect(at({ ...head, hash: 'BL9999' })).rejects.toThrow('HTTP 404'); // a block this node doesn't have
    }
  });

  it('throws if the node can’t answer, or it can’t be followed', async () => {
    const chain = new FakeChain();
    for (const bad of ['abcd', tx({ nullifiers: [], outputs: [] })]) {
      await expect(state(chain, bad)).rejects.toThrow('followed');
    }
    chain.onRequest = (name) => { if (name === 'readSet') throw new Error('HTTP 503'); };
    await expect(state(chain, tx())).rejects.toThrow('HTTP 503');
  });
});

describe('isTransactionRejected', () => {
  it('is true only when the transaction itself is the problem', () => {
    expect(isTransactionRejected(contractRejection())).toBe(true);
    expect(isTransactionRejected(new TransactionTooLargeError('too large'))).toBe(true);
    // These are about the relay or its node. The same transaction may still go through.
    for (const name of ['contract.balance_too_low', 'contract.counter_in_the_past', 'gas_exhausted.operation']) {
      const error = Object.assign(new Error('x'), { errors: [{ id: `proto.026-PtUSHuai.${name}` }] });
      expect(isTransactionRejected(error), name).toBe(false);
    }
    const others = [new Error('script_rejected'), null, undefined, 'script_rejected', { errors: 'x' }, { errors: [null, {}] }];
    for (const error of others) expect(isTransactionRejected(error)).toBe(false);
  });
});

describe('isRejectedAt', () => {
  const rejected = async (chain: FakeChain, body: ContractParams | ContractParams[], head = readHead(chain.client())) =>
    isRejectedAt(chain.client(), FACTORY, body, await head);
  const bodies = (a: string, b: string) => [
    { txns: [a] },
    [{ txns: [b] }, { contract: 'KT1Token', token_id: 0, txns: [a] }],
  ];

  it('dry-runs single transactions and batches', async () => {
    for (const i of [0, 1]) {
      const chain = new FakeChain();
      const [bad, good] = [tx(), tx()];
      expect(await rejected(chain, bodies(bad, good)[i]!)).toBe(false);
      chain.refuses = (t) => t === bad;
      expect(await rejected(chain, bodies(bad, good)[i]!)).toBe(true);
    }
  });

  it('checks the block it’s given, not the newest one', async () => {
    const chain = new FakeChain();
    const builtLater = tx({ builtAt: chain.level + 1 });
    const before = await readHead(chain.client());
    chain.pass(1);
    expect(await rejected(chain, { txns: [builtLater] }, Promise.resolve(before))).toBe(true);
    expect(await rejected(chain, { txns: [builtLater] })).toBe(false);
  });

  it('counts being too large only for a single transaction (batches get lower limits)', async () => {
    const chain = new FakeChain();
    chain.tooLarge = () => true;
    expect(await rejected(chain, { txns: [tx()] })).toBe(true);
    expect(await rejected(chain, [{ txns: [tx()] }, { txns: [tx()] }])).toBe(false);
  });
});
