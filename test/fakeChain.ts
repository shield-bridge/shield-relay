import type { TezosToolkit } from '@tezos-x/octez.js';

export const XTZ_SET = 'KT1XtzSet';
export const TOKEN_SET = 'KT1TokenSet';
export const FEE_MUTEZ = 750_000;

/** What each transaction made by saplingTx() spends and creates. The fake chain uses this,
 *  not the code under test, to decide what happens to it. */
const made = new Map<string, { nullifiers: string[]; outputs: string[] }>();

/** A hex Sapling transaction with the real layout. */
export function saplingTx(opts: { nullifiers: string[]; outputs: string[]; boundData: string }): string {
  const u32 = (n: number): string => n.toString(16).padStart(8, '0');
  const sized = (hex: string): string => u32(hex.length / 2) + hex;
  const spend = (nullifier: string): string => '11'.repeat(32) + nullifier + '22'.repeat(32 + 192 + 64);
  const output = (commitment: string): string =>
    commitment + '33'.repeat(192 + 32 + 32) + sized('44'.repeat(60)) + '55'.repeat(24 + 80 + 24);
  const tx =
    sized(opts.nullifiers.map(spend).join('')) +
    sized(opts.outputs.map(output).join('')) +
    '66'.repeat(64 + 8 + 32) + // binding signature, balance, root
    sized(opts.boundData);
  made.set(tx, { nullifiers: opts.nullifiers, outputs: opts.outputs });
  return tx;
}

/** Data the relay can't read as a Sapling transaction, but that this chain accepts. */
export function unreadableTx(hex: string): string {
  made.set(hex, { nullifiers: [], outputs: [] });
  return hex;
}

/** The error octez.js throws when a dry run says the contract rejects the transaction. */
export const contractRejection = (): Error =>
  Object.assign(new Error('{"prim":"Unit"}'), {
    name: 'TezosOperationError',
    errors: [
      { kind: 'temporary', id: 'proto.026-PtUSHuai.michelson_v1.runtime_error' },
      { kind: 'temporary', id: 'proto.026-PtUSHuai.michelson_v1.script_rejected' },
    ],
  });

export interface Call {
  set: string;
  txns: string[];
}

/** How sending an operation goes:
 *  - included: normally.
 *  - notSent: the node never gets it.
 *  - lostReply: it's included, but the reply is lost, so the relay never learns its hash.
 *  - pending: the same, but it waits in the mempool until includePending().
 *  - confirmationFails: it's included, but waiting for its confirmation fails.
 *  - moved: it's confirmed in one block, but a reorg moves it to a later one.
 *  - dropped: it's confirmed, but a reorg puts it back in the mempool until includePending(). */
export type SendResult =
  | 'included'
  | 'notSent'
  | 'lostReply'
  | 'pending'
  | 'confirmationFails'
  | 'moved'
  | 'dropped';

interface Operation {
  hash: string;
  source: string;
  counter: number;
  calls: Call[];
}

/**
 * Just enough of a Tezos chain and node for the relay. Each note can be spent once, and a
 * batch applies completely or not at all. Counters and set contents have a history, and
 * an operation takes the next counter when it's signed, not when it's pinned.
 */
export class FakeChain {
  readonly worker = 'tz1worker';
  level = 1000;
  /** The age of the node's newest block. */
  headAgeMs = 4000;
  /** The node is behind: this is its newest block. */
  nodeLevel: number | undefined;
  /** The node has dropped everything older than this level. */
  oldestLevel = 0;
  /** The first transaction of each operation the node accepted, in order. */
  readonly sent: string[] = [];
  readonly estimates = new Map<string, number>();

  private pending: Operation | undefined;
  private readonly blocks = new Map<number, unknown[]>();
  private readonly counters: [level: number, counter: number][] = [[0, 100]];
  private readonly records: { level: number; set: string; nullifiers: string[]; outputs: string[] }[] = [];

  // Tests change these to make things happen.
  /** Runs before the node answers a request. Throw to make it fail. */
  onRequest: (name: string) => void = () => undefined;
  /** Runs after the node has answered, before the relay acts on it. */
  afterAnswer: (name: string) => void = () => undefined;
  /** Throw to make the nth gas estimate for a transaction fail. */
  onEstimate: (tx: string, n: number) => void = () => undefined;
  /** The contract refuses this transaction for some reason other than a spent note. */
  refuses: (tx: string) => boolean = () => false;
  /** Runs when a sent operation is about to be included. */
  beforeInclusion: (tx: string) => void = () => undefined;
  sendResult: (tx: string, timesSent: number) => SendResult = () => 'included';
  /** How much a transaction pays the worker. */
  pays: (tx: string) => number = () => FEE_MUTEZ;

  // ── the chain ──
  counterAt(level: number): number {
    return [...this.counters].reverse().find(([l]) => l <= level)![1];
  }

  /** The newest block the node has. */
  private get head(): number {
    return Math.min(this.level, this.nodeLevel ?? this.level);
  }

  private canApply(calls: Call[], level = this.level): boolean {
    const records = this.records.filter((r) => r.level <= level);
    const spent = new Set(records.flatMap((r) => r.nullifiers.map((n) => `${r.set} ${n}`)));
    return calls.every(({ set, txns }) =>
      txns.every((tx) => {
        const parts = made.get(tx.toLowerCase());
        if (!parts || this.refuses(tx)) return false;
        return parts.nullifiers.every((n) => {
          const key = `${set} ${n}`;
          return !spent.has(key) && spent.add(key);
        });
      }),
    );
  }

  private include(op: Operation): void {
    this.level += 1;
    if (op.source === this.worker) {
      if (op.counter !== this.counterAt(this.level) + 1) throw new Error('fake chain: wrong counter');
      this.counters.push([this.level, op.counter + op.calls.length - 1]);
    }
    const ok = this.canApply(op.calls);
    const contents = op.calls.map(({ set, txns }, i) => ({
      kind: 'transaction',
      source: op.source,
      counter: String(op.counter + i),
      destination: set,
      parameters: { entrypoint: 'default', value: txns.map((tx) => ({ bytes: tx.toLowerCase() })) },
      metadata: {
        operation_result: { status: ok ? 'applied' : i === 0 ? 'failed' : 'skipped' },
        internal_operation_results: ok ? this.payouts(txns) : [],
      },
    }));
    this.blocks.set(this.level, [{ hash: op.hash, contents }]);
    if (!ok) return;
    for (const { set, txns } of op.calls) {
      const parts = txns.map((tx) => made.get(tx.toLowerCase())!);
      this.records.push({
        level: this.level,
        set,
        nullifiers: parts.flatMap((p) => p.nullifiers),
        outputs: parts.flatMap((p) => p.outputs),
      });
    }
  }

  private payouts(txns: string[]): unknown[] {
    const amount = txns.reduce((sum, tx) => sum + this.pays(tx.toLowerCase()), 0);
    return amount > 0
      ? [{ kind: 'transaction', destination: this.worker, amount: String(amount), result: { status: 'applied' } }]
      : [];
  }

  /** The worker's account sends an operation with these calls. */
  fromWorker(calls: Call[], hash = `op-direct-${this.level}`): void {
    this.include({ hash, source: this.worker, counter: this.counterAt(this.level) + 1, calls });
  }

  /** The worker's account sends something else, like a `relay registry` command. */
  registryCommand(): void {
    this.level += 1;
    const counter = this.counterAt(this.level) + 1;
    this.counters.push([this.level, counter]);
    const parameters = { entrypoint: 'update', value: { string: 'https://relay.example' } };
    const metadata = { operation_result: { status: 'applied' } };
    this.blocks.set(this.level, [
      { hash: `op-registry-${this.level}`, contents: [{ source: this.worker, counter: String(counter), parameters, metadata }] },
    ]);
  }

  /** Some other account sends an operation with these calls. */
  fromSomeoneElse(calls: Call[], counter = 7): void {
    this.include({ hash: `op-other-${this.level}`, source: 'tz1someoneElse', counter, calls });
  }

  /** Put the operations of the last two blocks in one block, newest first. */
  mergeLastBlocks(): void {
    const [older, newer] = [this.level - 1, this.level].map((level) => this.blocks.get(level) ?? []);
    this.blocks.delete(this.level);
    this.level -= 1;
    this.blocks.set(this.level, [...newer!, ...older!]);
    for (const entry of [...this.counters, ...this.records]) {
      if (Array.isArray(entry)) entry[0] = Math.min(entry[0], this.level);
      else entry.level = Math.min(entry.level, this.level);
    }
  }

  /** Include the operation waiting in the mempool, if there is one. */
  includePending(): void {
    const op = this.pending;
    this.pending = undefined;
    if (op) this.include(op);
  }

  /** Let `n` blocks pass without any of our operations. */
  pass(n: number): void {
    this.level += n;
  }

  /** Switch to a node whose newest block is `blocks` behind, or (with 0) to one that's up to date. */
  fallBehind(blocks: number): void {
    this.nodeLevel = blocks === 0 ? undefined : this.level - blocks;
  }

  /** Remove the results from an included operation, as a node that doesn't keep them would. */
  dropResults(level: number): void {
    for (const op of this.blocks.get(level) as { contents: { metadata?: unknown }[] }[]) {
      op.contents.forEach((c) => delete c.metadata);
    }
  }

  // ── the node and octez.js ──
  private async send(calls: Call[]): Promise<unknown> {
    await this.answer('preapply', () => undefined);
    if (!this.canApply(calls, this.head)) throw contractRejection();
    if (this.head < this.level) throw new Error('HTTP 500: this node is behind, so the operation goes nowhere');
    const tx = calls[0]!.txns[0]!;
    const result = this.sendResult(tx, this.sent.filter((t) => t === tx).length);
    if (result === 'notSent') throw new Error('HTTP 503');
    if (this.pending) throw new Error('Operation conflict: this account already has one in the mempool');
    this.sent.push(tx);
    const hash = `op${this.sent.length}`;
    const op = { hash, source: this.worker, counter: this.counterAt(this.level) + 1, calls };
    if (result === 'moved' || result === 'dropped') this.level += 1; // the block it was first in
    let includedInBlock = this.level;
    if (result === 'pending' || result === 'dropped') this.pending = op;
    else {
      this.beforeInclusion(tx);
      this.include(op);
      if (result !== 'moved') includedInBlock = this.level;
    }
    if (result === 'pending' || result === 'lostReply') throw new Error('socket hang up');
    return {
      hash,
      includedInBlock,
      confirmation: async () => {
        if (result === 'confirmationFails') throw new Error('Confirmation polling timed out');
      },
    };
  }

  private async answer<T>(name: string, value: () => T): Promise<T> {
    this.onRequest(name);
    const result = value();
    this.afterAnswer(name);
    return result;
  }

  /** The level a request asks for. Like a real node, 404 if it doesn't have that block. */
  private at(options?: { block: string }): number {
    const level = !options || options.block === 'head' ? this.head : Number(options.block);
    if (level > this.head || level < this.oldestLevel) {
      throw Object.assign(new Error('Http error response: (404)'), { name: 'HttpResponseError', status: 404 });
    }
    return level;
  }

  client(): TezosToolkit {
    const estimate = async (calls: Call[]): Promise<void> => {
      const tx = calls[0]!.txns[0]!;
      const n = (this.estimates.get(tx) ?? 0) + 1;
      this.estimates.set(tx, n);
      await this.answer('estimate', () => this.onEstimate(tx, n));
      if (!this.canApply(calls, this.head)) throw contractRejection();
    };
    const tokenSet = async (contract: string): Promise<string | undefined> =>
      contract === 'KT1Token' ? TOKEN_SET : undefined;
    return {
      rpc: {
        getContract: (_account: string, options?: { block: string }) =>
          this.answer('getContract', () => ({ counter: String(this.counterAt(this.at(options))) })),
        getBlockHeader: () =>
          this.answer('getBlockHeader', () => ({
            level: this.head,
            timestamp: new Date(Date.now() - this.headAgeMs).toISOString(),
          })),
        getBlock: (options: { block: string }) =>
          this.answer('getBlock', () => ({ operations: [[], [], [], this.blocks.get(this.at(options)) ?? []] })),
        getSaplingDiffByContract: (set: string, options: { block: string }) =>
          this.answer('getSaplingDiff', () => {
            const level = this.at(options);
            const records = this.records.filter((r) => r.set === set && r.level <= level);
            return {
              nullifiers: records.flatMap((r) => r.nullifiers),
              commitments_and_ciphertexts: records.flatMap((r) => r.outputs.map((cm) => [cm, {}])),
            };
          }),
        getChainId: async () => 'NetX',
        simulateOperation: (
          { operation }: { operation: { contents: (Call & { counter: number })[] } },
          options?: { block: string },
        ) =>
          this.answer('simulate', () => {
            const level = this.at(options);
            if (operation.contents[0]!.counter !== this.counterAt(level) + 1) {
              throw new Error('Http error response: (500) contract.counter_in_the_future');
            }
            const ok = this.canApply(operation.contents, level);
            return {
              contents: operation.contents.map(({ txns }) => ({
                metadata: {
                  operation_result: { status: ok ? 'applied' : 'failed' },
                  internal_operation_results: ok ? this.payouts(txns) : [],
                },
              })),
            };
          }),
      },
      prepare: {
        contractCall: (call: Call) =>
          this.answer('prepare', () => {
            const counter = this.counterAt(this.head) + 1;
            return { opOb: { branch: 'B', contents: [{ ...call, counter }] } };
          }),
      },
      estimate: {
        contractCall: async (call: Call) => {
          await estimate([call]);
          return { consumedMilligas: '30000000', gasLimit: 34_000, storageLimit: 300, suggestedFeeMutez: 4700 };
        },
      },
      contract: {
        at: async (address: string) => ({
          storage: async () => ({
            tez: XTZ_SET,
            token_fa_1_2: { get: tokenSet },
            token_fa_2: { get: ({ contract }: { contract: string }) => tokenSet(contract) },
          }),
          methodsObject: {
            default: (txns: string[]) => ({ set: address, txns, send: () => this.send([{ set: address, txns }]) }),
          },
        }),
        batch: () => {
          const calls: Call[] = [];
          const batch = {
            withContractCall: (call: Call) => {
              calls.push({ set: call.set, txns: call.txns });
              return batch;
            },
            send: async () => {
              await estimate(calls);
              return this.send(calls);
            },
          };
          return batch;
        },
      },
    } as unknown as TezosToolkit;
  }
}
