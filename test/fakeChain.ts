import type { TezosToolkit } from '@tezos-x/octez.js';

export const XTZ_SET = 'KT1XtzSet';
export const TOKEN_SET = 'KT1TokenSet';
export const FEE_MUTEZ = 750_000;
export const BLOCK_MS = 6000;
/** Part of every fake node's address, so tests can check that it stays private. */
export const NODE_KEY = 'SECRET-API-KEY';

interface Made {
  nullifiers: string[];
  outputs: string[];
  /** It's built on this block, so a node that doesn't have it yet rejects it. */
  builtAt: number;
}
/** What each transaction made by saplingTx() spends and creates. The fake chain uses this,
 *  not the code under test, to decide what happens to it. */
const made = new Map<string, Made>();

/** A hex Sapling transaction with the real layout. */
export function saplingTx(opts: {
  nullifiers: string[];
  outputs: string[];
  boundData: string;
  builtAt?: number;
}): string {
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
  made.set(tx, { nullifiers: opts.nullifiers, outputs: opts.outputs, builtAt: opts.builtAt ?? 0 });
  return tx;
}

const nodeError = (...ids: string[]) => ids.map((id) => ({ kind: 'temporary', id: `proto.026-PtUSHuai.${id}` }));
const REJECTED = nodeError('michelson_v1.runtime_error', 'michelson_v1.script_rejected');
const TOO_LARGE = nodeError('gas_exhausted.operation');
const operationError = (message: string, errors: object[]): Error =>
  Object.assign(new Error(message), { name: 'TezosOperationError', errors });

/** The error octez.js throws when a dry run says the contract rejects the transaction. */
export const contractRejection = (): Error => operationError('{"prim":"Unit"}', REJECTED);

export interface Call {
  set: string;
  txns: string[];
}

/** How sending an operation goes:
 *  - included: normally.
 *  - notSent: the node never gets it.
 *  - lostReply: it's included, but the reply is lost, so the relay never learns its hash.
 *  - pending: the same, but it waits in the mempool until includePending().
 *  - waiting: the reply arrives, but it waits in the mempool until includePending(). */
export type SendResult = 'included' | 'notSent' | 'lostReply' | 'pending' | 'waiting';

interface Operation {
  hash: string;
  source: string;
  counter: number;
  calls: Call[];
  /** A contract made the calls, not the sender. */
  viaContract?: boolean;
}

/** A connection from one run of the relay. Once it's dead, nothing it asks for is answered. */
interface Session {
  alive: boolean;
  /** octez.js's shared stream of new blocks had a failed request, so it never works again. */
  streamBroken?: boolean;
}

const chains: FakeChain[] = [];

/** Use this in place of fetch(). It answers for whichever fake node the address belongs to. */
export async function fakeFetch(input: unknown): Promise<unknown> {
  const url = new URL(String(input));
  const chain = chains.find((c) => url.href.startsWith(c.url));
  if (!chain) throw new Error(`fetch failed: ${url.href}`);
  return chain.readSetOverHttp(url);
}

/**
 * Just enough of a Tezos chain and node for the relay. Each note can be spent once, a batch
 * applies completely or not at all, and sets, blocks and counters all have a history.
 * An operation takes the next counter when it's signed, and confirmations need new blocks.
 */
export class FakeChain {
  readonly url: string;
  readonly worker = 'tz1worker';
  level = 1000;
  /** The age of the newest block. */
  headAgeMs = 1000;
  /** The node is behind: this is its newest block. */
  nodeLevel: number | undefined;
  /** The node has dropped everything older than this level... */
  oldestLevel = 0;
  /** ...and answers requests for it with this status. */
  droppedStatus = 404;
  /** The first transaction of each operation the node accepted, in order. */
  readonly sent: string[] = [];
  /** How many gas estimates each transaction has had. */
  readonly estimates = new Map<string, number>();

  private pending: Operation | undefined;
  private outageEnds = 0;
  private readonly blocks = new Map<number, Operation[]>();
  private readonly results = new Map<Operation, boolean>();
  private readonly hidden = new Set<number>();
  private counters: [level: number, counter: number][] = [[0, 100]];
  private records: { level: number; set: string; op: Operation; nullifiers: string[]; outputs: string[] }[] = [];

  // Tests change these to make things happen.
  /** Runs before the node answers a request. Throw to make it fail. */
  onRequest: (name: string) => void = () => undefined;
  /** Runs after the node has answered (and which block it read), before the relay acts on it. */
  afterAnswer: (name: string, level?: number) => void = () => undefined;
  /** Throw to make the nth gas estimate for a transaction fail. */
  onEstimate: (tx: string, n: number) => void = () => undefined;
  /** A contract rejects this transaction for some reason other than its notes. */
  refuses: (tx: string) => boolean = () => false;
  /** This transaction needs more gas than any operation can have. */
  tooLarge: (tx: string) => boolean = () => false;
  /** It passes dry runs, but fails in its block for some reason other than its notes. */
  failsInBlock: (tx: string) => boolean = () => false;
  /** Runs when a sent operation is about to be included. */
  beforeInclusion: (tx: string) => void = () => undefined;
  /** Runs when the node has accepted an operation. */
  afterSend: (tx: string) => void = () => undefined;
  sendResult: (tx: string, timesSent: number) => SendResult = () => 'included';
  /** How much a transaction pays the worker. */
  pays: (tx: string) => number = () => FEE_MUTEZ;

  constructor() {
    chains.push(this);
    this.url = `http://node-${chains.length}.test/v1/${NODE_KEY}`;
  }

  // ── the chain ──
  counterAt(level: number): number {
    return [...this.counters].reverse().find(([l]) => l <= level)![1];
  }

  /** The newest block the node has. */
  private get head(): number {
    return Math.min(this.level, this.nodeLevel ?? this.level);
  }

  private timeOf(level: number): number {
    return Date.now() - this.headAgeMs - (this.level - level) * BLOCK_MS;
  }

  /** Would these calls apply on top of this block? If not, why not? */
  private problem(calls: Call[], level: number): object[] | undefined {
    const spent = new Set(
      this.records.filter((r) => r.level <= level).flatMap((r) => r.nullifiers.map((n) => `${r.set} ${n}`)),
    );
    for (const { set, txns } of calls) {
      for (const tx of txns) {
        if (this.tooLarge(tx)) return TOO_LARGE;
        const parts = made.get(tx.toLowerCase());
        if (!parts || this.refuses(tx) || parts.builtAt > level) return REJECTED;
        for (const n of parts.nullifiers) {
          if (spent.has(`${set} ${n}`)) return REJECTED;
          spent.add(`${set} ${n}`);
        }
      }
    }
    return undefined;
  }

  private include(op: Operation, level = this.level + 1): void {
    this.level = Math.max(this.level, level);
    if (op.source === this.worker) {
      if (op.counter !== this.counterAt(level) + 1) throw new Error('fake chain: wrong counter');
      this.counters.push([level, op.counter + op.calls.length - 1]);
    }
    const applied = !this.problem(op.calls, level) && !op.calls.some((c) => c.txns.some((tx) => this.failsInBlock(tx)));
    this.results.set(op, applied);
    this.blocks.set(level, [...(this.blocks.get(level) ?? []), op]);
    if (!applied) return;
    for (const { set, txns } of op.calls) {
      const parts = txns.map((tx) => made.get(tx.toLowerCase())!);
      this.records.push({
        level,
        set,
        op,
        nullifiers: parts.flatMap((p) => p.nullifiers),
        outputs: parts.flatMap((p) => p.outputs),
      });
    }
  }

  /** The worker's account sends something else, like a `relay registry` command. */
  registryCommand(): void {
    this.level += 1;
    this.counters.push([this.level, this.counterAt(this.level) + 1]);
  }

  /** Someone else's operation makes these calls, directly or through a contract, in a new
   *  block or in the newest one. */
  fromSomeoneElse(calls: Call[], options: { viaContract?: boolean; sameBlock?: boolean } = {}): void {
    const { viaContract, sameBlock } = options;
    const op = { hash: `op-other-${this.level}`, source: 'tz1someoneElse', counter: 7, calls, viaContract };
    this.include(op, sameBlock ? this.level : this.level + 1);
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

  /** Every request fails for this long. */
  outage(ms: number): void {
    this.outageEnds = Date.now() + ms;
  }

  /** A reorg takes an operation out of its block: into the next one, or back to the mempool. */
  reorg(hash: string, to: 'nextBlock' | 'mempool'): void {
    const [level, ops] = [...this.blocks].find(([, list]) => list.some((op) => op.hash === hash))!;
    const op = ops.find((o) => o.hash === hash)!;
    this.blocks.set(level, ops.filter((o) => o !== op));
    this.records = this.records.filter((r) => r.op !== op);
    this.counters = this.counters.filter(([l]) => l !== level);
    if (to === 'mempool') this.pending = op;
    else this.include(op, level + 1);
  }

  /** The node stops showing results for this block. */
  hideResults(level: number): void {
    this.hidden.add(level);
  }

  // ── what the node says ──
  private payouts(calls: Call[], applied: boolean): object[] {
    const amount = calls.flatMap((c) => c.txns).reduce((sum, tx) => sum + this.pays(tx.toLowerCase()), 0);
    if (!applied || amount === 0) return [];
    return [{ kind: 'transaction', destination: this.worker, amount: String(amount), result: { status: 'applied' } }];
  }

  private describe(op: Operation, level: number): object {
    const applied = this.results.get(op)!;
    const call = ({ set, txns }: Call) => ({
      kind: 'transaction',
      destination: set,
      parameters: { entrypoint: 'default', value: txns.map((tx) => ({ bytes: tx.toLowerCase() })) },
    });
    const status = (i: number) => ({ status: applied ? 'applied' : i === 0 ? 'failed' : 'skipped' });
    const metadata = (i: number, internal: object[]) =>
      this.hidden.has(level) ? {} : { metadata: { operation_result: status(i), internal_operation_results: internal } };
    const contents = op.viaContract
      ? [
          {
            kind: 'transaction',
            destination: 'KT1Router',
            parameters: { entrypoint: 'go', value: { prim: 'Unit' } },
            ...metadata(0, [...op.calls.map((c) => ({ ...call(c), result: status(0) })), ...this.payouts(op.calls, applied)]),
          },
        ]
      : op.calls.map((c, i) => ({ ...call(c), ...metadata(i, this.payouts([c], applied)) }));
    return {
      hash: op.hash,
      contents: contents.map((c, i) => ({ source: op.source, counter: String(op.counter + i), ...c })),
    };
  }

  private async send(calls: Call[], session: Session): Promise<unknown> {
    await this.answer('preapply', session, () => undefined);
    const problem = this.problem(calls, this.head);
    if (problem) throw operationError('{"prim":"Unit"}', problem);
    if (this.head < this.level) throw new Error('HTTP 500: this node is behind, so the operation goes nowhere');
    const tx = calls[0]!.txns[0]!;
    const result = this.sendResult(tx, this.sent.filter((t) => t === tx).length);
    if (result === 'notSent') throw new Error('HTTP 503');
    if (this.pending) throw new Error('Operation conflict: this account already has one in the mempool');
    this.sent.push(tx);
    const op: Operation = {
      hash: `op${this.sent.length}`,
      source: this.worker,
      counter: this.counterAt(this.level) + 1,
      calls,
    };
    if (result === 'pending' || result === 'waiting') this.pending = op;
    else {
      this.beforeInclusion(tx);
      this.include(op);
    }
    this.afterSend(tx);
    if (result === 'pending' || result === 'lostReply') throw new Error('socket hang up');
    // Only for older versions of the relay: octez.js's confirmation().
    const client = this;
    return {
      hash: op.hash,
      includedInBlock: Number.POSITIVE_INFINITY, // until it's found
      async confirmation(this: { includedInBlock: number }): Promise<void> {
        for (let waited = 0; waited <= 180_000; waited += 2000) {
          if (!session.streamBroken) {
            try {
              await client.answer('confirmation', session, () => undefined);
            } catch (e) {
              session.streamBroken = true;
              throw e;
            }
            const found = [...client.blocks].find(([, ops]) => ops.includes(op));
            if (found) {
              this.includedInBlock = found[0];
              return;
            }
          }
          await new Promise((resolve) => setTimeout(resolve, 2000));
        }
        throw new Error('Confirmation polling timed out');
      },
    };
  }

  private async answer<T>(
    name: string,
    session: Session | undefined,
    value: () => T,
    level?: number,
  ): Promise<T> {
    if (session && !session.alive) return new Promise(() => undefined);
    if (Date.now() < this.outageEnds) throw new Error(`GET ${this.url}/${name} fetch failed`);
    this.onRequest(name);
    const result = value();
    this.afterAnswer(name, level);
    return result;
  }

  /** The level a request asks for. Like a real node, it fails if it doesn't have that block. */
  private at(block = 'head'): number {
    const level = block === 'head' ? this.head : Number(block.replace(/^BL/, ''));
    const status = level > this.head ? 404 : level < this.oldestLevel ? this.droppedStatus : 200;
    if (status !== 200) throw Object.assign(new Error(`Http error response: (${status})`), { status });
    return level;
  }

  /** single_sapling_get_diff, with its offsets. */
  async readSetOverHttp(url: URL): Promise<unknown> {
    const [, block, set] = /\/blocks\/([^/]+)\/context\/contracts\/([^/]+)\/single_sapling_get_diff$/.exec(url.pathname)!;
    return this.answer('readSet', undefined, () => {
      let level: number;
      try {
        level = this.at(block);
      } catch (e) {
        return { ok: false, status: (e as { status: number }).status, json: async () => ({}) };
      }
      const diff = this.readSet(set!, level);
      const from = (name: string) => Number(url.searchParams.get(name) ?? 0);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          root: '00',
          nullifiers: diff.nullifiers.slice(from('offset_nullifier')),
          commitments_and_ciphertexts: diff.commitments_and_ciphertexts.slice(from('offset_commitment')),
        }),
      };
    });
  }

  private readSet(set: string, level: number) {
    const records = this.records.filter((r) => r.set === set && r.level <= level);
    return {
      nullifiers: records.flatMap((r) => r.nullifiers),
      commitments_and_ciphertexts: records.flatMap((r) => r.outputs.map((cm) => [cm, {}])),
    };
  }

  /** A connection for one run of the relay. Set `session.alive` to false to make it crash. */
  client(session: Session = { alive: true }): TezosToolkit {
    const answer = <T>(name: string, value: () => T, level?: number): Promise<T> =>
      this.answer(name, session, value, level);
    const estimate = async (calls: Call[]): Promise<void> => {
      const tx = calls[0]!.txns[0]!;
      const n = (this.estimates.get(tx) ?? 0) + 1;
      this.estimates.set(tx, n);
      await answer('estimate', () => this.onEstimate(tx, n));
      const problem = this.problem(calls, this.head);
      if (problem) throw operationError('{"prim":"Unit"}', problem);
    };
    const prepared = (calls: Call[]) =>
      answer('prepare', () => ({
        opOb: {
          branch: 'B',
          contents: calls.map((c, i) => ({ set: c.set, txns: c.txns, counter: this.counterAt(this.head) + 1 + i })),
        },
      }));
    const tokenSet = async (contract: string): Promise<string | undefined> =>
      contract === 'KT1Token' ? TOKEN_SET : undefined;
    return {
      rpc: {
        getRpcUrl: () => this.url,
        getContract: (_account: string, options?: { block: string }) =>
          answer('getContract', () => ({ counter: String(this.counterAt(this.at(options?.block))) })),
        getBlockHeader: () =>
          answer('getBlockHeader', () => ({
            hash: `BL${this.head}`,
            level: this.head,
            timestamp: new Date(this.timeOf(this.head)).toISOString(),
          })),
        getBlock: (options?: { block: string }) =>
          answer(
            'getBlock',
            () => {
              const level = this.at(options?.block);
              return { operations: [[], [], [], (this.blocks.get(level) ?? []).map((op) => this.describe(op, level))] };
            },
            Number(options?.block),
          ),
        // Only for older versions of the relay.
        getSaplingDiffByContract: (set: string, options?: { block: string }) =>
          answer('readSet', () => this.readSet(set, this.at(options?.block))),
        getChainId: async () => 'NetX',
        simulateOperation: (
          { operation }: { operation: { contents: (Call & { counter: number })[] } },
          options?: { block: string },
        ) =>
          answer('simulate', () => {
            const level = this.at(options?.block);
            if (operation.contents[0]!.counter !== this.counterAt(level) + 1) {
              throw new Error('Http error response: (500) contract.counter_in_the_future');
            }
            const errors = this.problem(operation.contents, level);
            return {
              contents: operation.contents.map((call, i) => ({
                metadata: {
                  operation_result: !errors ? { status: 'applied' } : i === 0 ? { status: 'failed', errors } : { status: 'skipped' },
                  internal_operation_results: this.payouts([call], !errors),
                },
              })),
            };
          }),
      },
      prepare: { contractCall: (call: Call) => prepared([call]), batch: (calls: Call[]) => prepared(calls) },
      estimate: {
        contractCall: async (call: Call) => {
          await estimate([call]);
          return { consumedMilligas: '30100000', gasLimit: 30_100, storageLimit: 300, suggestedFeeMutez: 4700 };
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
            default: (txns: string[]) => ({
              set: address,
              txns,
              toTransferParams: () => ({ set: address, txns }),
              send: () => this.send([{ set: address, txns }], session),
            }),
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
              return this.send(calls, session);
            },
          };
          return batch;
        },
      },
    } as unknown as TezosToolkit;
  }
}
