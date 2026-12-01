import { describe, expect, it } from 'vitest';
import type { ContractParams } from '../src/core/types.js';
import {
  findSentOperation,
  includedOperationApplied,
  isTransactionRejected,
  nodeHasBlockAfter,
  readSaplingTx,
  transactionState,
} from '../src/core/outcome.js';
import { TransactionTooLargeError } from '../src/core/broadcast.js';
import { contractRejection, FakeChain, saplingTx, TOKEN_SET, unreadableTx, XTZ_SET } from './fakeChain.js';

// A real shadownet transaction (opCHZAgNVGqwSB39oYV4oyi1zP29pAY8T7S2eqtkWsePEg3w1ae, level 2620082),
// and the nullifiers and commitments the set added in that block.
const REAL_TX =
  '000002c08abe33ed7757cd915b05c6aea3cbeb02921e61fbdea57fa6fe15e5e00dc9445cf38b5129358db76a0a4ffc553f67' +
  '49f27f6181ad973acffd12908301a3cfcda254da9fc2c556d4a97a2807740c15821e93bf7a2c681dcc745c56893c5dc0a6d8' +
  '84ee4a09967fbb8e41785852d5f9574c6f0aab137b2c554aa206bfeebf1536ade381eda9a6615b45bf59e6c8e33172e8959a' +
  '2f1f0d44cdc8890d633b9bb81c947b493a594659735e17a0f8dd78d849b5ed7bc1ff0a297d52f7d465bdc0e9cdec1144f999' +
  '7200d7298ea6aebe230a08de0278aaaf8b60e28de4ebbec0df714c8cec978e00fbea71228ee45e5731817fe9ae50480040e2' +
  '866b8168b59ed004eb342986814d9945bda4e293151409edcc1bb2977163518138b5530e63aa2621fdd4209f76601a87fe23' +
  '838ee5dbaa28dbcf61fe6411843a076a8f4aebaee9fe3bcd0b759ddc9aad9d644a5d84dbeacb5aa76fac5ef343d02dabd192' +
  '5eabe01198079d7359fcaa7b3e92d1bf1d273a9cfb97b8375ec7c498e67ed2424b541f777453e5fd9497f14bc1872bad4c95' +
  '985a00e010b9a7d2bc5cb2ddc08170c719965f5854da9fc2c556d4a97a2807740c15821e93bf7a2c681dcc745c56893c5dc0' +
  'a6d886c21983c6f6fbbcae914b57641c38597056da3b6ae388348c06e63daaed48a92e4db502a82340f490af6ef5f82ef4fa' +
  'b812fe515ebc4d7b3f1efdb4237a8efb50fec25c99e2d802e8a4acf00a8e7e81328635c95d6ccb4b328e9540197523a50b77' +
  '0b1790eae6ba129975a3b422a7cf7ed70563edb4789ebc95215bf6d687ac93f56ea19c53965c2b59e0e3ae2502048aa1b1fc' +
  'b2426a7c3931b52afcc745d8a1e75479cdbf72b33536da9306edc0458fa6c25d7ae23e3874d04f67f4753c78e45cda9e40ac' +
  '4d39c0fd2575fe5d6bbc2ec4881079596422017e1507cc760b856b82189a266debb677a04f83b13fe2dc3e8f2030360eda3d' +
  '2640f31ae4787203000003e67fb31d99978add5ec9c33216cd5320fcb53388e500fc03ad563401a4af70f701a162e9fc26ce' +
  'e1e4bef4ab2edce78de9c3bcffa350627364e2d5adf5acb03f4dff0827d9802b880563a89fc0021535dbb98664268fd21716' +
  'e8eb66e473b0d8af4a01bf28365fe1172e983d7042dce01756e7bc9ca33b52f96a12528a2fb5419108553ac261a2be0252b3' +
  '6c304c57a5ec3beb92f55ce50e38062d3e118b7defe6134adb000a72ea874452497b328f746d968adc2a82cb666324ddbc05' +
  'fb14d7de12519bee270ca8e60b5490b7456992ee38588ea835ad446911341c6caa7c5b61848aecef5f12315a6af3b662f3a9' +
  '76b67a4d4d04e3d5df65fef658f23bf7efaf750482454ee94dd83f767ec42a76b3dd05d153c7667d85a1c760fec9d6d4ba16' +
  '0000004f2d949aa3654da4ed65e4bf9d638c23c24f19a9eeed0546cd7bac97eee5c2e239abb02c187b6c5bb1d7e8db180adf' +
  'ae657fb22fc0eb9ae4320f8c2cccc00fd2d9406b2f2bcd3bb280d616c2f14557fb0180058bf559d547b675222b124a77186f' +
  '0e82eba955649ee0ade8cfa06323c7886953278225af9f112a83d728557340b5cf2710ee4e8bd3a3b1c3ed97b6493c977515' +
  '5850d5fd354efede535d80964070159e24543e0cb14f2266d934dec9a7a25f4d004dcf051c673eaf5af3db1d4e91f0dbf491' +
  'df04238d960175f1a841c6adcaa8a1a18f1fdc20e050423b400cf1490b6a45d2ca2e8fa29c64ca802ef915825bebdb4eb918' +
  'f02df0a8f56d946b1b67e7560818e0c8c7aba0f612ef2c6e6845e8447d37c7e88cf31addbd90a384ca998157824ad42ac5df' +
  'c99cdff6381749cc99838c731fb17e683cf8dc5697ce3d8170f5fa335699d3f79a97be92ee4c88012967603cb9ee2b8d3b1e' +
  'e4dc05a9cad537d0592fef4b072d30a8542d6e469edcfe5ab4bad0a35bbe952ffbea590c12a0b16b1181e762a6c4e19e00fd' +
  'b383ed4fb702b6790e554a15b98afec7c5eb7baf3064e2a1b1e0fdd7117948e2a26ea61108917c098326825dd61d38315802' +
  'a1c2b1cf75b1056322f24387812ce379c705eecd0a201b8e59f17e7b0d7bf7a18cbb7b348dfd0659de74b4983b39fa70dc00' +
  '00004f9f7f9b1d347dd272ae1c6fdb8f98b35cf0341220b827d1ef23baf0b56b793964252492b8bdf5e0c9db6bd861b3c7db' +
  '7c2bf3b7658bb219d3a24f609844cff1f13125d103632570b590b8b05db6469a368d88715913deddcf7087b04718b575f908' +
  'dc91e9e9bd9a10fb9017abbd2ea8706665c4a355f13abc7e113e2b2a463c6adedff25f3e4a790b55eefc057ef06a9c7b7638' +
  'be3608ec79e207eaa3c5636546d476701b0f263c3c8fc6796a6b4dcbfa9ba577bbb419ca9d71f45beee9df7c4ff1deb1a8e4' +
  '8157a34b44b78f8548f13d4bacc8197607ff80c433b172c8f5f81ef84d20bb3a9f405b3480cb62c55e013547fab0f9f39148' +
  'f5d6dc3a7e4992ef07cf2087a4292eb9babc3ec2ba041e0300000000000000009fdb2b88ac8df84a118675a07b375c3dd1d5' +
  '9ad8e3e17f0d7ee2f16971daa34f00000000';
const REAL_NULLIFIERS = [
  'f38b5129358db76a0a4ffc553f6749f27f6181ad973acffd12908301a3cfcda2',
  'e5fd9497f14bc1872bad4c95985a00e010b9a7d2bc5cb2ddc08170c719965f58',
];
const REAL_COMMITMENTS = [
  '7fb31d99978add5ec9c33216cd5320fcb53388e500fc03ad563401a4af70f701',
  'adcaa8a1a18f1fdc20e050423b400cf1490b6a45d2ca2e8fa29c64ca802ef915',
];

/** 32 bytes of hex, different for each n. */
const id = (n: number): string => n.toString(16).padStart(4, '0').repeat(16);
let nextId = 1;
/** A new transaction that spends its own note. */
const tx = (opts: { nullifiers?: string[]; outputs?: string[]; boundData?: string } = {}): string => {
  const n = nextId++;
  return saplingTx({
    nullifiers: opts.nullifiers ?? [id(n)],
    outputs: opts.outputs ?? [id(n + 30_000)],
    boundData: opts.boundData ?? id(n),
  });
};
const xtz = (...txns: string[]) => ({ set: XTZ_SET, txns });
const state101 = (chain: FakeChain, txn: string) =>
  transactionState(chain.client(), 'KT1Factory', chain.worker, 101, { txns: [txn] });

describe('readSaplingTx', () => {
  it('reads a real transaction exactly as the chain recorded it, in either case', () => {
    const expected = { nullifiers: REAL_NULLIFIERS, commitments: REAL_COMMITMENTS };
    expect(readSaplingTx(REAL_TX)).toEqual(expected);
    expect(readSaplingTx(REAL_TX.toUpperCase())).toEqual(expected);
  });

  it('reads any number of notes and outputs', () => {
    for (const nullifiers of [[], [id(1)], [id(1), id(2), id(3)]]) {
      for (const outputs of [[], [id(4)], [id(4), id(5)]]) {
        expect(readSaplingTx(saplingTx({ nullifiers, outputs, boundData: '' }))).toEqual({ nullifiers, commitments: outputs });
      }
    }
  });

  it('returns undefined for anything else, without throwing or running on', () => {
    const cutShort = [1, 8, 400, 1700].map((bytes) => REAL_TX.slice(0, bytes * 2)); // 1700: in the last output
    const oddSpends = `0000000100${'0000015f'}${'00'.repeat(500)}`; // 1 byte of spends, 351 of outputs
    const bad = ['', 'abc', 'zz', 'ff'.repeat(50_000), oddSpends, `zz${REAL_TX.slice(2)}`, ...cutShort];
    for (const hex of bad) expect(readSaplingTx(hex), `${hex.slice(0, 20)}, ${hex.length / 2} bytes`).toBeUndefined();
  });
});

describe('findSentOperation', () => {
  const find = (chain: FakeChain, transaction: ContractParams | ContractParams[], pinned = 100) =>
    findSentOperation(chain.client(), chain.worker, pinned, transaction);

  it('finds the operation however long ago it was, and later ones don’t hide it', async () => {
    for (const [before, after] of [[0, 0], [0, 1], [3, 7], [40, 500], [1, 20_000]] as const) {
      const chain = new FakeChain();
      const ours = tx();
      chain.pass(before);
      chain.fromWorker([xtz(ours)], 'op-ours');
      const operation = { hash: 'op-ours', level: chain.level, applied: true };
      chain.pass(after);
      expect(await find(chain, { txns: [ours] })).toEqual({ operation, level: chain.level, counter: 101 });
      chain.fromWorker([xtz(tx())]);
      chain.pass(after);
      expect(await find(chain, { txns: [ours.toUpperCase()] })).toEqual({ operation, level: chain.level, counter: 102 });
    }
  });

  it('finds nothing before it lands, or if other operations used the counter', async () => {
    const chain = new FakeChain();
    const ours = tx();
    expect(await find(chain, { txns: [ours] })).toEqual({ operation: undefined, level: 1000, counter: 100 });
    chain.fromWorker([xtz(tx()), { set: TOKEN_SET, txns: [tx()] }]);
    chain.registryCommand();
    chain.pass(30);
    expect(await find(chain, { txns: [ours] })).toEqual({ operation: undefined, level: 1032, counter: 103 });
  });

  it('finds it behind operations that were already on their way', async () => {
    const chain = new FakeChain();
    const ours = tx();
    chain.fromWorker([xtz(tx()), { set: TOKEN_SET, txns: [tx()] }]);
    chain.pass(2);
    chain.registryCommand();
    chain.fromWorker([xtz(ours)], 'op-ours');
    chain.pass(900);
    expect((await find(chain, { txns: [ours] })).operation).toMatchObject({ hash: 'op-ours', applied: true });
  });

  it('only looks after the pin', async () => {
    const chain = new FakeChain();
    const ours = tx();
    chain.fromWorker([xtz(ours)]);
    expect((await find(chain, { txns: [ours] }, 101)).operation).toBeUndefined();
  });

  it('only matches the whole transaction: not one hidden in another’s data, or part of a batch', async () => {
    const ours = tx();
    const hidden: [string, Parameters<FakeChain['fromWorker']>[0]][] = [
      ['in the bound data', [xtz(tx({ boundData: ours }))]],
      ['as JSON in the bound data', [xtz(tx({ boundData: Buffer.from(JSON.stringify([[{ bytes: ours }]])).toString('hex') }))]],
      ['next to another transaction', [xtz(ours, tx())]],
      ['in a batch', [xtz(ours), { set: TOKEN_SET, txns: [tx()] }]],
    ];
    for (const [where, calls] of hidden) {
      const chain = new FakeChain();
      chain.fromWorker(calls);
      expect((await find(chain, { txns: [ours] })).operation, where).toBeUndefined();
    }
  });

  it('matches a batch only if every part is there, in order', async () => {
    const [a, b] = [tx(), tx()];
    const batch = [{ txns: [a] }, { contract: 'KT1Token', token_id: 0, txns: [b] }];
    const chain = new FakeChain();
    chain.fromWorker([xtz(a), { set: TOKEN_SET, txns: [b] }]);
    expect((await find(chain, batch)).operation).toMatchObject({ applied: true });
    expect((await find(chain, [...batch].reverse())).operation).toBeUndefined();
    expect((await find(chain, { txns: [a, b] })).operation).toBeUndefined();
  });

  it('isn’t fooled by someone else’s operation with the same transaction', async () => {
    const chain = new FakeChain();
    const ours = tx();
    chain.registryCommand();
    chain.fromSomeoneElse([xtz(ours)], 101); // even with the same counter, earlier in the same block
    chain.mergeLastBlocks();
    expect(await find(chain, { txns: [ours] })).toMatchObject({ operation: undefined, counter: 101 });
  });

  it('checks every operation when a block has more than one', async () => {
    const chain = new FakeChain();
    const ours = tx();
    chain.registryCommand();
    chain.fromWorker([xtz(ours)], 'op-ours');
    chain.mergeLastBlocks();
    expect((await find(chain, { txns: [ours] })).operation).toMatchObject({ hash: 'op-ours', applied: true });
  });

  it('reports one that failed as not applied, but prefers one that applied', async () => {
    const chain = new FakeChain();
    const ours = tx();
    chain.refuses = () => true;
    chain.fromWorker([xtz(ours)], 'op-failed');
    expect((await find(chain, { txns: [ours] })).operation).toMatchObject({ hash: 'op-failed', applied: false });
    chain.refuses = () => false;
    chain.fromWorker([xtz(ours)], 'op-applied');
    expect((await find(chain, { txns: [ours] })).operation).toMatchObject({ hash: 'op-applied', applied: true });
  });

  it('works on a node that has dropped older blocks', async () => {
    const chain = new FakeChain();
    const ours = tx();
    chain.pass(5000);
    chain.oldestLevel = chain.level - 2; // stepping back quickly goes past what it still has
    chain.fromWorker([xtz(ours)], 'op-ours');
    chain.pass(60);
    expect((await find(chain, { txns: [ours] })).operation).toMatchObject({ hash: 'op-ours', applied: true });
  });

  it('throws instead of missing one the node can’t show, even if it can show a later one', async () => {
    const chain = new FakeChain();
    const ours = tx();
    chain.fromWorker([xtz(ours)]);
    chain.pass(50);
    chain.oldestLevel = chain.level;
    chain.pass(50);
    await expect(find(chain, { txns: [ours] })).rejects.toThrow('counter 101');
    chain.fromWorker([xtz(tx())]);
    chain.oldestLevel = chain.level; // the first block it still has is the later operation's
    chain.pass(50);
    await expect(find(chain, { txns: [ours] })).rejects.toThrow('counter 101');
  });

  it('throws if the node is from before the pin, instead of saying nothing happened', async () => {
    const chain = new FakeChain();
    const ours = tx();
    chain.registryCommand();
    chain.fromWorker([xtz(ours)]);
    chain.pass(5);
    chain.fallBehind(7);
    await expect(find(chain, { txns: [ours] }, 101)).rejects.toThrow('behind');
    await expect(state101(chain, ours)).rejects.toThrow('behind');
    chain.fallBehind(0);
    expect((await find(chain, { txns: [ours] }, 101)).operation).toMatchObject({ applied: true });
  });

  it('throws if the node doesn’t have its result, or can’t answer', async () => {
    const chain = new FakeChain();
    const ours = tx();
    chain.fromWorker([xtz(ours)]);
    chain.dropResults(chain.level);
    await expect(find(chain, { txns: [ours] })).rejects.toThrow('result');
    for (const name of ['getBlockHeader', 'getContract', 'getBlock']) {
      chain.onRequest = (request) => { if (request === name) throw new Error('HTTP 503'); };
      await expect(find(chain, { txns: [ours] }), name).rejects.toThrow('HTTP 503');
    }
    // An error part-way through isn't mistaken for a dropped block.
    let answers = 1;
    chain.onRequest = (request) => { if (request === 'getContract' && answers-- <= 0) throw new Error('HTTP 503'); };
    await expect(find(chain, { txns: [ours] })).rejects.toThrow('HTTP 503');
  });

  it('throws if it can’t tell how many counters an operation used', async () => {
    const chain = new FakeChain();
    const ours = tx();
    chain.fromWorker([xtz(tx()), { set: TOKEN_SET, txns: [tx()] }]);
    chain.fromWorker([xtz(ours)]);
    const client = chain.client();
    const { getBlock } = client.rpc as unknown as { getBlock: (o: { block: string }) => Promise<{ operations: { contents: { counter?: string }[] }[][] }> };
    Object.assign(client.rpc, {
      getBlock: async (options: { block: string }) => {
        const block = await getBlock(options);
        for (const op of block.operations[3]!) op.contents.slice(1).forEach((c) => delete c.counter);
        return block;
      },
    });
    await expect(findSentOperation(client, chain.worker, 100, { txns: [ours] })).rejects.toThrow('counter 101');
  });

  it('does a limited amount of work, however much the worker has done since', async () => {
    const chain = new FakeChain();
    for (let i = 0; i < 200; i++) { chain.pass(100); chain.registryCommand(); }
    let requests = 0;
    chain.onRequest = () => { requests++; };
    expect(await find(chain, { txns: [tx()] })).toMatchObject({ operation: undefined, counter: 300 });
    expect(requests).toBeLessThan(150);

    const longChain = new FakeChain();
    const ours = tx();
    longChain.pass(16_000_000);
    longChain.fromWorker([xtz(ours)]);
    longChain.pass(3);
    requests = 0;
    longChain.onRequest = () => { requests++; };
    expect((await find(longChain, { txns: [ours] })).operation).toBeDefined();
    expect(requests).toBeLessThan(10); // the usual case: a retry a few blocks later
  });
});

describe('transactionState', () => {
  const state = async (chain: FakeChain, transaction: ContractParams | ContractParams[], pinned: number | null = 100) =>
    (await transactionState(chain.client(), 'KT1Factory', chain.worker, pinned, transaction)).state;

  it('is open until it’s applied, and then applied, whoever sent it and however long ago', async () => {
    for (const send of ['fromWorker', 'fromSomeoneElse'] as const) {
      const chain = new FakeChain();
      const ours = tx();
      chain.fromWorker([xtz(tx())]); // another job moves the counter
      expect(await state(chain, { txns: [ours] })).toBe('open');
      chain[send]([xtz(ours)]);
      chain.pass(100_000);
      chain.oldestLevel = chain.level; // it doesn't need the node's history
      for (const pinned of [100, null]) expect(await state(chain, { txns: [ours.toUpperCase()] }, pinned)).toBe('applied');
    }
  });

  it('is still open after being included but failing for another reason', async () => {
    const chain = new FakeChain();
    const ours = tx();
    chain.refuses = () => true;
    chain.fromWorker([xtz(ours)]);
    expect(await state(chain, { txns: [ours] })).toBe('open');
  });

  it('is dead once another transaction spends any of its notes', async () => {
    const chain = new FakeChain();
    chain.fromSomeoneElse([xtz(tx({ nullifiers: [id(50_000)] }))]);
    expect(await state(chain, { txns: [tx({ nullifiers: [id(50_000)] })] })).toBe('dead');
    expect(await state(chain, { txns: [tx({ nullifiers: [id(50_001), id(50_000)] })] })).toBe('dead');
    expect(await state(chain, { txns: [tx({ nullifiers: [id(50_001)] })] })).toBe('open');

    // Even if it shares some of its outputs with the one that did.
    chain.fromSomeoneElse([xtz(tx({ nullifiers: [id(50_002)], outputs: [id(50_003), id(50_004)] }))]);
    const ours = tx({ nullifiers: [id(50_002)], outputs: [id(50_003), id(50_005)] });
    expect(await state(chain, { txns: [ours] })).toBe('dead');
  });

  it('needs its notes to be spent, as well as its outputs to exist', async () => {
    const chain = new FakeChain();
    chain.fromSomeoneElse([xtz(tx({ outputs: [id(51_000)] }))]);
    expect(await state(chain, { txns: [tx({ outputs: [id(51_000)] })] })).toBe('open');
  });

  it('treats a batch as a whole, with each part checked in its own set', async () => {
    const chain = new FakeChain();
    const [a, b, c] = [tx(), tx(), tx()];
    const batch = [{ txns: [a, b] }, { contract: 'KT1Token', token_id: 0, txns: [c] }];
    expect(await state(chain, batch)).toBe('open');
    chain.fromSomeoneElse([{ set: TOKEN_SET, txns: [a, b] }]); // the wrong set
    expect(await state(chain, batch)).toBe('open');
    chain.fromWorker([xtz(a, b), { set: TOKEN_SET, txns: [c] }]);
    expect(await state(chain, batch)).toBe('applied');

    const other = new FakeChain();
    other.fromSomeoneElse([xtz(a, b)]); // only part of it
    expect(await state(other, batch)).toBe('dead');
  });

  it('reads each set once, however many parts use it', async () => {
    const chain = new FakeChain();
    let reads = 0;
    chain.onRequest = (name) => { if (name === 'getSaplingDiff') reads++; };
    await state(chain, [{ txns: [tx()] }, { txns: [tx()] }, { contract: 'KT1Token', token_id: 0, txns: [tx()] }, { txns: [tx()] }]);
    expect(reads).toBe(2);
  });

  it('reads the chain at one block, and returns the counter from that same block', async () => {
    const chain = new FakeChain();
    const ours = tx({ outputs: [] });
    chain.afterAnswer = (name) => {
      if (name === 'getBlockHeader') { chain.afterAnswer = () => undefined; chain.fromWorker([xtz(ours)]); }
    };
    const look = () => transactionState(chain.client(), 'KT1Factory', chain.worker, 100, { txns: [ours] });
    expect(await look()).toEqual({ state: 'open', counter: 100 }); // pinning 101 here would lose it
    expect(await look()).toEqual({ state: 'applied', counter: 101 });
  });

  describe('with no outputs (the notes are used exactly)', () => {
    it('is applied only if our own operation applied', async () => {
      const chain = new FakeChain();
      const ours = tx({ outputs: [] });
      expect(await state(chain, { txns: [ours] })).toBe('open');
      chain.fromWorker([xtz(tx())]);
      expect(await state(chain, { txns: [ours] })).toBe('open');
      chain.fromWorker([xtz(ours)]);
      chain.pass(300);
      expect(await state(chain, { txns: [ours] })).toBe('applied');
    });

    it('is dead if another transaction spent its notes', async () => {
      const chain = new FakeChain();
      const [ours, theirs] = [1, 2].map(() => tx({ nullifiers: [id(52_000)], outputs: [] }));
      chain.fromWorker([xtz(theirs!)]);
      expect(await state(chain, { txns: [ours!] })).toBe('dead');
      expect(await state(chain, { txns: [ours!] }, null)).toBe('dead');
    });

    it('throws, instead of calling it dead, if the node can’t show who spent its notes', async () => {
      const chain = new FakeChain();
      const ours = tx({ outputs: [] });
      chain.fromWorker([xtz(ours)]);
      chain.pass(50);
      chain.oldestLevel = chain.level;
      await expect(state(chain, { txns: [ours] })).rejects.toThrow('counter 101');
    });
  });

  it('can’t be decided from data it can’t read, except by finding our own operation', async () => {
    const chain = new FakeChain();
    const ours = unreadableTx('abcd');
    expect(await state(chain, { txns: [ours] })).toBe('open');
    chain.fromSomeoneElse([xtz(ours)]);
    expect(await state(chain, { txns: [ours] })).toBe('open');
    chain.fromWorker([xtz(ours)]);
    expect(await state(chain, { txns: [ours] })).toBe('applied');
    expect(await state(chain, { txns: [ours] }, null)).toBe('open');
  });

  it('throws if the node can’t answer, so an error is never taken as an answer', async () => {
    for (const name of ['getBlockHeader', 'getContract', 'getSaplingDiff']) {
      const chain = new FakeChain();
      chain.onRequest = (request) => { if (request === name) throw new Error('HTTP 503'); };
      await expect(state(chain, { txns: [tx()] }), name).rejects.toThrow('HTTP 503');
    }
  });
});

describe('includedOperationApplied', () => {
  it('tells applied, failed and unknown apart', async () => {
    const chain = new FakeChain();
    const look = (hash: string, level: number) => includedOperationApplied(chain.client(), hash, level);
    chain.fromWorker([xtz(tx()), { set: TOKEN_SET, txns: [tx()] }], 'op-good'); // 1001
    chain.refuses = () => true;
    chain.fromWorker([xtz(tx()), { set: TOKEN_SET, txns: [tx()] }], 'op-bad'); // 1002
    expect(await look('op-good', 1001)).toBe(true);
    expect(await look('op-bad', 1002)).toBe(false);
    expect(await look('op-good', 1002)).toBeUndefined();
    chain.dropResults(1001);
    expect(await look('op-good', 1001)).toBeUndefined();
    await expect(look('op-good', 5000)).rejects.toThrow('404');
  });
});

describe('isTransactionRejected', () => {
  it('is true only when the transaction itself is the problem', () => {
    expect(isTransactionRejected(contractRejection())).toBe(true);
    expect(isTransactionRejected(new TransactionTooLargeError('too large'))).toBe(true);
    // These are about the relay or its node. The same transaction may still go through.
    for (const name of ['contract.balance_too_low', 'contract.counter_in_the_past', 'gas_exhausted.block']) {
      const error = Object.assign(new Error('x'), { errors: [{ id: `proto.026-PtUSHuai.${name}` }] });
      expect(isTransactionRejected(error), name).toBe(false);
    }
    const others = [new Error('script_rejected'), null, undefined, 'script_rejected', { errors: 'x' }, { errors: [null, {}] }];
    for (const error of others) expect(isTransactionRejected(error)).toBe(false);
  });
});

describe('nodeHasBlockAfter', () => {
  it('compares the node’s newest block with the given time', async () => {
    const chain = new FakeChain();
    chain.headAgeMs = 90_000;
    expect(await nodeHasBlockAfter(chain.client(), Date.now() - 100_000)).toBe(true);
    expect(await nodeHasBlockAfter(chain.client(), Date.now() - 80_000)).toBe(false);
  });
});
