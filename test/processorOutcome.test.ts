import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractParams } from '../src/core/types.js';
import { Processor } from '../src/runtime/processor.js';
import { rehydrate } from '../src/runtime/rehydrate.js';
import { WorkerQueue } from '../src/runtime/workerQueue.js';
import { SqliteStore } from '../src/store/sqlite.js';
import { BLOCK_MS, FakeChain, fakeFetch, FEE_MUTEZ, NODE_KEY, saplingTx, TOKEN_SET, XTZ_SET, type Call } from './fakeChain.js';

// Whole jobs through the real processor, queue, SQLite store and send code, against a
// simulated chain. A job's result must match what happened to its own transaction. That
// can't be told from the worker's counter, which every job on that worker shares, or from
// our own operation, because anyone can copy a transaction once it's been sent.
//
// Tests marked "(as before)" also pass on the version before any of this (500fabd).

const SECOND = 1000;
const MINUTE = 60 * SECOND;
/** Long enough for a job to finish normally, with payments waiting for 2 confirmations. */
const NORMAL = 2 * BLOCK_MS + 2 * SECOND;
/** Long enough for all of a job's retries. */
const ALL_RETRIES = 5 * MINUTE;

/** 32 bytes of hex, different for each n. */
const id = (n: number): string => n.toString(16).padStart(4, '0').repeat(16);
let nextId = 1;
/** A new transaction that spends its own note and creates one output. */
const tx = (opts: Partial<Parameters<typeof saplingTx>[0]> = {}): string => {
  const n = nextId++;
  return saplingTx({ nullifiers: [id(n)], outputs: [id(n + 30_000)], boundData: id(n), ...opts });
};
/** A different transaction that spends the same note as the one just made by tx(). */
const rivalOfLast = (): string => tx({ nullifiers: [id(nextId - 1)] });
const xtz = (...txns: string[]): Call => ({ set: XTZ_SET, txns });
const token = (...txns: string[]): Call => ({ set: TOKEN_SET, txns });
/** A batch with one part in the XTZ set and one in a token's. */
const batchOf = (a: string, b: string): ContractParams[] => [{ txns: [a] }, { contract: 'KT1Token', token_id: 0, txns: [b] }];
/** Run these tests for a normal transaction, and for one that uses its notes exactly. */
const KINDS = [
  ['with outputs', () => tx()],
  ['with no outputs', () => tx({ outputs: [] })],
] as const;

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
let dir: string;
let store: SqliteStore;
let chain: FakeChain;
let relay: Processor;
let session: { alive: boolean } = { alive: false };

/** Start the relay on the same database. If it's already running, it crashes first. */
function startRelay(): void {
  session.alive = false;
  session = { alive: true };
  const queue = new WorkerQueue();
  relay = new Processor({
    config: {
      REQUIRE_JOB_SECRET: false,
      legacyFlatMaxTxs: 0,
      factoryContract: 'KT1Factory',
      CONFIRMATIONS_PHASE1: 2,
      CONFIRMATIONS_PHASE2: 1,
      PAYMENT_AMOUNT_MUTEZ: BigInt(FEE_MUTEZ),
    },
    store,
    queue,
    workers: [{ index: 0, tezosAddress: chain.worker, client: chain.client(session) }],
    logger: log,
    metrics: {
      jobs: { inc: () => undefined },
      broadcast: { startTimer: () => () => undefined },
      paymentReplayRejected: { inc: () => undefined },
    },
  } as unknown as ConstructorParameters<typeof Processor>[0]);
  rehydrate(store, queue, relay, log as never);
}

function newJob(jobId: string): void {
  store.createJob({
    jobId, paymentPoolIndex: 0, broadcastPoolIndex: 0, memo: 'm', jobSecretHash: 'h',
    expiresAt: 9e9, quotedFeeMutez: FEE_MUTEZ, quotedTxCount: 5, legacyQuote: false,
  });
}
function pay(jobId: string, payment: string): void {
  newJob(jobId);
  relay.submitPayment(jobId, undefined, { txns: [payment] });
}
/** Submit a user's transaction for a job whose fee is already paid. */
function submit(jobId: string, body: ContractParams | ContractParams[]): void {
  newJob(jobId);
  store.setJobStatus(jobId, 'payment_confirmed');
  relay.submitUserTransaction(jobId, undefined, body);
}
const status = (jobId: string): string => store.getJob(jobId)!.status;
const taskOf = (jobId: string): string => store.listWork({ jobId, includeDiscarded: true, limit: 5 })[0]!.taskId;
const run = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const timesSent = (t: string): number => chain.sent.filter((s) => s === t).length;

/** Another user's transaction goes through on the same worker, which moves its counter. */
async function anotherJobRuns(): Promise<void> {
  const jobId = `job-other-${nextId}`;
  submit(jobId, { txns: [tx()] });
  await run(SECOND);
  expect(status(jobId)).toBe('completed');
}
/** Do something once, just before the node gets this kind of request, or just after it answers. */
function before(request: string, action: () => void): void {
  chain.onRequest = (name) => {
    if (name !== request) return;
    chain.onRequest = () => undefined;
    action();
  };
}
function after(request: string, action: () => void): void {
  chain.afterAnswer = (name) => {
    if (name !== request) return;
    chain.afterAnswer = () => undefined;
    action();
  };
}
/** Just before our operation is included, someone else's lands with these calls. */
function firstInBlock(calls: Call[], options?: { viaContract?: boolean }): void {
  chain.beforeInclusion = () => {
    chain.beforeInclusion = () => undefined;
    chain.fromSomeoneElse(calls, options);
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', fakeFetch);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  Object.values(log).forEach((f) => f.mockClear());
  dir = mkdtempSync(join(tmpdir(), 'relay-outcome-'));
  store = new SqliteStore(join(dir, 'relay.db'));
  store.init();
  chain = new FakeChain();
  setInterval(() => chain.pass(1), BLOCK_MS); // new blocks keep coming
  startRelay();
});
afterEach(() => {
  session.alive = false;
  store.close();
  rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('a user transaction that goes through', () => {
  it('is completed with one send, whatever its shape (as before)', async () => {
    const bodies = [{ txns: [tx()] }, { txns: [tx({ outputs: [] })] }, { txns: [tx(), tx()] }, batchOf(tx(), tx())];
    for (const [i, body] of bodies.entries()) {
      submit(`job-${i}`, body);
      await run(SECOND);
      expect(status(`job-${i}`)).toBe('completed');
      expect(store.getJob(`job-${i}`)!.userTxHash).toBe(`op${i + 1}`);
    }
    expect(chain.sent).toHaveLength(4);
  });

  it('is completed once it’s included, however long that takes, without sending it again (as before)', async () => {
    const t = tx();
    chain.sendResult = () => 'waiting';
    submit('job-1', { txns: [t] });
    await run(2 * MINUTE);
    expect(status('job-1')).toBe('injecting_user_tx');
    chain.includePending();
    await run(2 * SECOND);
    expect(status('job-1')).toBe('completed');
    expect(timesSent(t)).toBe(1);
  });

  for (const [kind, make] of KINDS) {
    it(`${kind}: is completed despite node errors after it’s sent, with no delay to later jobs`, async () => {
      const t = make();
      chain.afterSend = (s) => { if (s === t) chain.outage(5 * SECOND); };
      submit('job-1', { txns: [t] });
      await run(10 * SECOND);
      expect(status('job-1')).toBe('completed');
      expect(timesSent(t)).toBe(1);
      await anotherJobRuns();
    });

    it(`${kind}: isn’t sent again after a lost reply, even if other jobs run first (as before)`, async () => {
      const t = make();
      chain.sendResult = (s) => (s === t ? 'lostReply' : 'included');
      submit('job-1', { txns: [t] });
      await run(SECOND);
      expect(status('job-1')).toBe('injecting_user_tx');
      await anotherJobRuns();
      await run(MINUTE);
      expect(status('job-1')).toBe('completed');
      expect(timesSent(t)).toBe(1);
    });

    it(`${kind}: is found after a crash, however long the relay is down (as before)`, async () => {
      const t = make();
      chain.sendResult = (s) => (s === t ? 'waiting' : 'included');
      submit('job-1', { txns: [t] });
      await run(SECOND);
      chain.includePending();
      session.alive = false;
      chain.pass(50_000);
      startRelay();
      await run(SECOND);
      expect(status('job-1')).toBe('completed');
      expect(timesSent(t)).toBe(1);
    });

    it(`${kind}: is found even if it lands at an awkward moment during a retry`, async () => {
      for (const request of ['getBlockHeader', 'readSet', 'getContract', 'estimate', 'preapply']) {
        const t = make();
        chain.sendResult = (s) => (s === t ? 'pending' : 'included');
        submit(`job-${request}`, { txns: [t] });
        await run(SECOND);
        after(request, () => chain.includePending());
        await run(MINUTE);
        expect(status(`job-${request}`), request).toBe('completed');
        expect(timesSent(t)).toBe(1);
      }
    });

    it(`${kind}: is still found after a switch to a node that’s behind, and back (as before)`, async () => {
      const t = make();
      for (let i = 0; i < 20; i++) chain.registryCommand();
      chain.sendResult = (s) => (s === t ? 'lostReply' : 'included');
      submit('job-1', { txns: [t] });
      await run(SECOND);
      chain.fallBehind(25);
      await run(10 * SECOND);
      expect(status('job-1')).toBe('injecting_user_tx');
      chain.fallBehind(0);
      await run(MINUTE);
      expect(status('job-1')).toBe('completed');
      expect(timesSent(t)).toBe(1);
    });

    it(`${kind}: is sent, not just reported as completed, if it never was and another job ran`, async () => {
      const t = make();
      let tries = 0;
      chain.sendResult = (s) => (s === t && ++tries === 1 ? 'notSent' : 'included');
      submit('job-1', { txns: [t] });
      await run(SECOND);
      await anotherJobRuns();
      await run(MINUTE);
      expect(status('job-1')).toBe('completed');
      expect(timesSent(t)).toBe(1); // in 500fabd: 0, but still "completed"
    });
  }
});

describe('a user transaction that someone else also sends', () => {
  for (const [kind, make] of KINDS) {
    for (const viaContract of [false, true]) {
      const how = viaContract ? 'through a contract' : 'directly';
      it(`${kind}: is completed if a copy sent ${how} lands first, so ours fails (as before)`, async () => {
        const t = make();
        firstInBlock([xtz(t)], { viaContract });
        submit('job-1', { txns: [t] });
        await run(SECOND);
        expect(status('job-1')).toBe('completed');
      });

      it(`${kind}: is completed if a copy sent ${how} lands after a lost reply, or before ours is sent`, async () => {
        const [a, b] = [make(), make()];
        chain.sendResult = () => 'pending';
        submit('job-1', { txns: [a] });
        await run(SECOND);
        chain.fromSomeoneElse([xtz(a)], { viaContract });
        chain.includePending(); // ours fails
        chain.sendResult = () => 'included';
        chain.fromSomeoneElse([xtz(b)], { viaContract });
        submit('job-2', { txns: [b] });
        await run(ALL_RETRIES);
        expect(status('job-1')).toBe('completed');
        expect(status('job-2')).toBe('completed');
        expect(timesSent(b)).toBe(0);
      });
    }

    it(`${kind}: isn’t called failed because a node that’s behind doesn’t have the copy (as before)`, async () => {
      const t = make();
      firstInBlock([xtz(t)]);
      chain.afterAnswer = (name, level) => {
        if (name === 'getBlock' && level === chain.level) chain.fallBehind(5); // once we've seen ours fail
        if (name === 'readSet') chain.fallBehind(0);
      };
      submit('job-1', { txns: [t] });
      await run(MINUTE);
      expect(status('job-1')).toBe('completed');
    });
  }

  it('isn’t called failed if a copy of part of a batch went through: that part has been paid', async () => {
    const [a, b] = [tx(), tx()];
    firstInBlock([xtz(a)]);
    submit('job-1', batchOf(a, b));
    await run(ALL_RETRIES);
    expect(status('job-1')).toBe('injecting_user_tx');
    startRelay();
    await run(ALL_RETRIES);
    expect(status('job-1')).toBe('injecting_user_tx');
    expect(chain.sent).toHaveLength(1); // nothing more is spent on it

    chain.fromSomeoneElse([token(b)]); // if the rest goes through too, it's done
    startRelay();
    await run(SECOND);
    expect(status('job-1')).toBe('completed');
  });

  it('isn’t completed if part of a batch went through, but another part can’t (as before)', async () => {
    const a = tx();
    const b = tx({ outputs: [] });
    const rival = rivalOfLast();
    chain.fromSomeoneElse([xtz(a)]);
    chain.fromSomeoneElse([token(rival)]);
    submit('job-1', batchOf(a, b));
    await run(ALL_RETRIES);
    expect(status('job-1')).toBe('injecting_user_tx'); // not failed either: part A has been paid
    expect(chain.sent).toHaveLength(0);
  });
});

describe('a user transaction that can’t go through', () => {
  it('is never reported as completed, even if another job moves the worker’s counter', async () => {
    const bad = tx();
    chain.refuses = (t) => t === bad;
    submit('job-1', { txns: [bad] });
    await run(SECOND);
    await anotherJobRuns();
    await run(ALL_RETRIES);
    expect(status('job-1')).toBe('user_tx_failed');
    expect(timesSent(bad)).toBe(0);
  });

  it('is reported as failed after its usual retries, and an operator can retry it', async () => {
    const bad = tx();
    chain.refuses = () => true;
    chain.headAgeMs = 5 * SECOND; // the newest block is often older than the last retry
    submit('job-1', { txns: [bad] });
    await run(30 * SECOND);
    expect(status('job-1')).toBe('injecting_user_tx'); // still trying
    await run(10 * SECOND);
    expect(status('job-1')).toBe('user_tx_failed');
    expect(chain.estimates.get(bad)).toBe(9);

    chain.refuses = () => false;
    expect(store.retryWork(taskOf('job-1')).changed).toBe(true);
    startRelay();
    await run(SECOND);
    expect(status('job-1')).toBe('completed');
    expect(timesSent(bad)).toBe(1);
  });

  it('the same for a batch', async () => {
    chain.refuses = () => true;
    submit('job-1', batchOf(tx(), tx()));
    await run(ALL_RETRIES);
    expect(status('job-1')).toBe('user_tx_failed');
  });

  for (const [kind, make] of KINDS) {
    it(`${kind}: is reported as failed if another transaction already spent its note`, async () => {
      const t = make();
      chain.fromSomeoneElse([xtz(rivalOfLast())]);
      submit('job-1', { txns: [t] });
      await run(ALL_RETRIES);
      expect(status('job-1')).toBe('user_tx_failed');
      expect(timesSent(t)).toBe(0);
    });

    it(`${kind}: the same if an earlier try may have sent it, because now nobody can`, async () => {
      const t = make();
      const rival = rivalOfLast();
      chain.sendResult = () => 'notSent';
      submit('job-1', { txns: [t] });
      await run(SECOND);
      chain.fromSomeoneElse([xtz(rival)]);
      await run(ALL_RETRIES);
      expect(status('job-1')).toBe('user_tx_failed');
    });

    it(`${kind}: is reported as failed, not completed, if its note is spent just before it’s included`, async () => {
      const t = make();
      firstInBlock([xtz(rivalOfLast())]);
      submit('job-1', { txns: [t] });
      await run(ALL_RETRIES);
      expect(status('job-1')).toBe('user_tx_failed');
      expect(timesSent(t)).toBe(1); // no more gas spent on it
    });
  }

  it('isn’t called failed if it was sent and only part of the batch is dead: anyone can send the rest', async () => {
    const [a, b] = [tx(), tx()];
    firstInBlock([token(rivalOfLast())]);
    submit('job-1', batchOf(a, b));
    await run(ALL_RETRIES);
    expect(status('job-1')).toBe('injecting_user_tx');
    expect(chain.sent).toHaveLength(1);
  });

  it('is reported as failed if it was never sent and only part of the batch is dead', async () => {
    const [a, b] = [tx(), tx()];
    chain.fromSomeoneElse([token(rivalOfLast())]);
    submit('job-1', batchOf(a, b));
    await run(ALL_RETRIES);
    expect(status('job-1')).toBe('user_tx_failed');
    expect(relay.getStatus('job-1', undefined).error).toContain('already been spent');
  });

  it('gives a reason people can understand', async () => {
    const reason = async (jobId: string): Promise<string | undefined> => {
      await run(ALL_RETRIES);
      expect(status(jobId)).toBe('user_tx_failed');
      return relay.getStatus(jobId, undefined).error;
    };
    chain.refuses = () => true;
    submit('job-rejected', { txns: [tx()] });
    expect(await reason('job-rejected')).toBe('The contract rejected this transaction, so it was never sent ({"prim":"Unit"}).');
    chain.refuses = () => false;

    const spent = tx();
    chain.fromSomeoneElse([xtz(rivalOfLast())]);
    submit('job-spent', { txns: [spent] });
    expect(await reason('job-spent')).toContain('already been spent');

    chain.tooLarge = () => true;
    submit('job-large', { txns: [tx()] });
    expect(await reason('job-large')).toContain('too large');
  });

  it('is left to recover while the relay’s own node is behind (as before)', async () => {
    const t = tx({ builtAt: chain.level + 5 });
    chain.pass(5);
    for (const [blocks, age] of [[6, 1000], [200, 1000], [0, 10 * MINUTE]] as const) {
      const jobId = `job-${blocks}-${age}`;
      const body = blocks ? t : tx();
      chain.fallBehind(blocks);
      if (blocks) chain.nodeLevel = 1004; // it stays behind
      chain.headAgeMs = age;
      chain.refuses = () => blocks === 0;
      submit(jobId, { txns: [body] });
      await run(ALL_RETRIES);
      expect(status(jobId)).toBe('injecting_user_tx');
      chain.fallBehind(0);
      chain.headAgeMs = 1000;
      chain.refuses = () => false;
      startRelay();
      await run(SECOND);
      expect(status(jobId), jobId).toBe('completed');
      if (blocks) break;
    }
  });

  it('is left to recover if the rejections come from a different node that’s behind (as before)', async () => {
    const t = tx({ builtAt: chain.level });
    const behind = ['estimate', 'preapply'];
    chain.onRequest = (name) => { chain.nodeLevel = behind.includes(name) ? 990 : undefined; };
    chain.afterAnswer = (name) => { if (name === 'estimate') chain.nodeLevel = 990; };
    submit('job-1', { txns: [t] });
    await run(ALL_RETRIES);
    expect(status('job-1')).toBe('injecting_user_tx');
    chain.onRequest = () => undefined;
    chain.afterAnswer = () => undefined;
    chain.fallBehind(0);
    startRelay();
    await run(SECOND);
    expect(status('job-1')).toBe('completed');
  });

  it('is left to recover if the last error was something else (as before)', async () => {
    const t = tx();
    chain.refuses = () => true;
    chain.onEstimate = (_t, n) => { if (n === 8) after('estimate', () => before('getContract', () => { throw new Error('HTTP 503'); })); };
    submit('job-1', { txns: [t] });
    await run(ALL_RETRIES);
    expect(status('job-1')).toBe('injecting_user_tx');
    expect(chain.estimates.get(t)).toBe(8);
  });

  it('goes through if a later try is accepted (as before)', async () => {
    const t = tx();
    chain.refuses = () => (chain.estimates.get(t) ?? 0) <= 3;
    submit('job-1', { txns: [t] });
    await run(MINUTE);
    expect(status('job-1')).toBe('completed');
    expect(timesSent(t)).toBe(1);
  });

  it('isn’t reported as failed if an earlier try could still land (as before)', async () => {
    const t = tx();
    chain.sendResult = () => 'pending';
    submit('job-1', { txns: [t] });
    await run(SECOND);
    chain.refuses = () => true; // for now: its note isn't spent
    await run(ALL_RETRIES);
    expect(status('job-1')).toBe('injecting_user_tx');

    chain.refuses = () => false;
    chain.includePending(); // and it does land
    startRelay();
    await run(SECOND);
    expect(status('job-1')).toBe('completed');
    expect(timesSent(t)).toBe(1);
  });

  it('is never reported as failed because its final state can’t be checked (as before)', async () => {
    const t = tx();
    chain.sendResult = () => 'pending';
    chain.onRequest = (name) => { if (name === 'readSet') throw new Error('HTTP 503'); };
    submit('job-1', { txns: [t] });
    await run(ALL_RETRIES);
    expect(status('job-1')).toBe('injecting_user_tx');
    chain.onRequest = () => undefined;
    chain.includePending();
    startRelay();
    await run(SECOND);
    expect(status('job-1')).toBe('completed');
  });

  it('is settled even if the first check of its final state fails', async () => {
    const t = tx();
    chain.fromSomeoneElse([xtz(rivalOfLast())]);
    let failures = 2;
    chain.onRequest = (name) => { if (name === 'readSet' && failures-- > 0) throw new Error('HTTP 503'); };
    submit('job-1', { txns: [t] });
    await run(ALL_RETRIES);
    expect(status('job-1')).toBe('user_tx_failed');
  });
});

describe('a user transaction that fails on chain with its notes unspent', () => {
  for (const [kind, make] of KINDS) {
    it(`${kind}: is sent again, for example if it needed more gas than its limit`, async () => {
      const t = make();
      chain.failsInBlock = () => timesSent(t) === 1;
      submit('job-1', { txns: [t] });
      await run(MINUTE);
      expect(status('job-1')).toBe('completed');
      expect(timesSent(t)).toBe(2);
    });

    it(`${kind}: costs the relay at most 2 failures, even across restarts, and is never called failed`, async () => {
      const t = make();
      chain.failsInBlock = () => true;
      submit('job-1', { txns: [t] });
      await run(ALL_RETRIES);
      startRelay();
      await run(ALL_RETRIES);
      expect(status('job-1')).toBe('injecting_user_tx'); // anyone could still send it
      expect(timesSent(t)).toBe(2);

      chain.failsInBlock = () => false;
      chain.fromSomeoneElse([xtz(t)]); // and someone does
      startRelay();
      await run(SECOND);
      expect(status('job-1')).toBe('completed');
      expect(timesSent(t)).toBe(2);
    });
  }

  it('can’t be used to make the relay send the same transaction over and over (as before)', async () => {
    for (const odd of [tx({ nullifiers: [], outputs: [] }), tx({ nullifiers: [] })]) {
      chain.sendResult = () => 'lostReply'; // the relay can't tell whether it applied, as it spends no notes
      submit(`job-${odd.length}`, { txns: [odd] });
      await run(ALL_RETRIES);
      startRelay();
      await run(ALL_RETRIES);
      expect(timesSent(odd)).toBe(1);
    }
  });
});

describe('node errors before a user transaction is sent', () => {
  it('one error at the first step no longer fails the paid job', async () => {
    before('getContract', () => { throw new Error('HTTP 503'); });
    submit('job-1', { txns: [tx()] });
    await run(MINUTE);
    expect(status('job-1')).toBe('completed');
  });

  it('brief errors at a later step still recover (as before)', async () => {
    chain.onEstimate = (_t, n) => { if (n <= 5) throw new Error('HTTP 503'); };
    submit('job-1', { txns: [tx()] });
    await run(MINUTE);
    expect(status('job-1')).toBe('completed');
  });

  it('a long outage at the first step still ends in failure, with nothing sent (as before)', async () => {
    chain.outage(60 * MINUTE);
    submit('job-1', { txns: [tx()] });
    await run(ALL_RETRIES);
    expect(status('job-1')).toBe('user_tx_failed');
    expect(chain.sent).toHaveLength(0);
  });

  it('a long outage at a later step is left to recover on restart (as before)', async () => {
    const t = tx();
    chain.onEstimate = () => { throw new Error('HTTP 503'); };
    submit('job-1', { txns: [t] });
    await run(ALL_RETRIES);
    expect(status('job-1')).toBe('injecting_user_tx');
    chain.onEstimate = () => undefined;
    startRelay();
    await run(SECOND);
    expect(status('job-1')).toBe('completed');
    expect(timesSent(t)).toBe(1);
  });

  it('a worker that can’t pay for gas is left to recover once it’s funded (as before)', async () => {
    chain.onEstimate = () => {
      throw Object.assign(new Error('balance too low'), { errors: [{ id: 'proto.026-PtUSHuai.contract.balance_too_low' }] });
    };
    submit('job-1', { txns: [tx()] });
    await run(ALL_RETRIES);
    expect(status('job-1')).toBe('injecting_user_tx');
    chain.onEstimate = () => undefined;
    startRelay();
    await run(SECOND);
    expect(status('job-1')).toBe('completed');
  });

  it('never show the node’s address to users, since it can include an API key', async () => {
    chain.outage(60 * MINUTE);
    submit('job-1', { txns: [tx()] });
    pay('job-2', tx());
    await run(ALL_RETRIES);
    for (const [jobId, expected] of [['job-1', 'user_tx_failed'], ['job-2', 'payment_failed']] as const) {
      const { error, status: shown } = relay.getStatus(jobId, undefined);
      expect(shown).toBe(expected);
      expect(error).toBeTruthy();
      expect(JSON.stringify(store.getJob(jobId))).not.toContain(NODE_KEY);
      store.setJobStatus(jobId, expected, { errorMessage: `GET ${chain.url}/x failed` }); // as older versions saved it
      expect(relay.getStatus(jobId, undefined).error).toBe('GET (node) failed');
    }
  });
});

describe('a fee payment', () => {
  for (const [kind, make] of KINDS) {
    it(`${kind}: is confirmed normally, with one send (as before)`, async () => {
      const t = make();
      pay('job-1', t);
      await run(NORMAL);
      expect(status('job-1')).toBe('payment_confirmed');
      expect(timesSent(t)).toBe(1);
    });

    it(`${kind}: is confirmed despite node errors after it’s sent, with no delay to later jobs`, async () => {
      const t = make();
      chain.afterSend = (s) => { if (s === t) chain.outage(5 * SECOND); };
      pay('job-1', t);
      await run(NORMAL);
      expect(status('job-1')).toBe('payment_confirmed');
      expect(timesSent(t)).toBe(1);
      await anotherJobRuns();
    });

    it(`${kind}: isn’t confirmed because another job moved the counter, if it was never sent`, async () => {
      const t = make();
      chain.onEstimate = (s) => { if (s === t) throw new Error('HTTP 503'); };
      pay('job-1', t);
      await run(SECOND);
      await anotherJobRuns();
      await run(ALL_RETRIES);
      expect(status('job-1')).not.toBe('payment_confirmed');
      expect(timesSent(t)).toBe(0);
      expect(() => relay.submitUserTransaction('job-1', undefined, { txns: [tx()] })).toThrow(/not confirmed/);
    });

    it(`${kind}: is confirmed after a lost reply, other jobs and a crash, however long ago (as before)`, async () => {
      const t = make();
      chain.sendResult = (s) => (s === t ? 'lostReply' : 'included');
      pay('job-1', t);
      await run(SECOND);
      expect(status('job-1')).toBe('verifying_payment');
      await anotherJobRuns();
      session.alive = false;
      chain.pass(50_000);
      startRelay();
      await run(SECOND);
      expect(status('job-1')).toBe('payment_confirmed');
      expect(timesSent(t)).toBe(1);
    });

    it(`${kind}: isn’t failed if it lands at an awkward moment during a retry`, async () => {
      const land = () => chain.includePending();
      for (const [when, arrange] of [
        ['after the first check', () => after('readSet', land)],
        ['before it’s prepared', () => before('prepare', land)],
        ['before the dry run', () => before('simulate', land)],
        ['after the dry run', () => after('simulate', land)],
        ['before it’s sent', () => before('preapply', land)],
      ] as const) {
        const t = make();
        chain.sendResult = (s) => (s === t ? 'pending' : 'included');
        pay(`job-${when}`, t);
        await run(SECOND);
        arrange();
        await run(MINUTE);
        expect(status(`job-${when}`), when).toBe('payment_confirmed');
        expect(timesSent(t)).toBe(1);
      }
    });

    it(`${kind}: isn’t failed because of a node from before the block it was built on`, async () => {
      for (const restart of [false, true]) {
        const t = saplingTx({ nullifiers: [id(nextId)], outputs: make === KINDS[0][1] ? [id(nextId + 30_000)] : [], boundData: id(nextId++), builtAt: chain.level });
        chain.sendResult = (s) => (s === t ? 'lostReply' : 'included');
        pay(`job-${restart}`, t);
        await run(SECOND);
        chain.fallBehind(2); // the worker's counter is the same there
        if (restart) startRelay();
        await run(5 * SECOND);
        expect(status(`job-${restart}`)).toBe('verifying_payment');
        chain.fallBehind(0);
        if (restart) startRelay();
        await run(MINUTE);
        expect(status(`job-${restart}`)).toBe('payment_confirmed');
        expect(timesSent(t)).toBe(1);
      }
    });

    it(`${kind}: is still found after a switch to a node that’s behind, and back (as before)`, async () => {
      const t = make();
      for (let i = 0; i < 20; i++) chain.registryCommand();
      chain.sendResult = (s) => (s === t ? 'lostReply' : 'included');
      pay('job-1', t);
      await run(SECOND);
      chain.fallBehind(25);
      await run(10 * SECOND);
      expect(status('job-1')).toBe('verifying_payment');
      chain.fallBehind(0);
      await run(MINUTE);
      expect(status('job-1')).toBe('payment_confirmed');
      expect(timesSent(t)).toBe(1);
    });

    it(`${kind}: isn’t failed if a reorg moves it or drops it before it’s final`, async () => {
      for (const to of ['nextBlock', 'mempool'] as const) {
        const t = make();
        pay(`job-${to}`, t);
        await run(SECOND);
        chain.reorg(`op${chain.sent.length}`, to);
        await run(NORMAL);
        if (to === 'mempool') expect(status(`job-${to}`)).toBe('verifying_payment');
        chain.includePending();
        await run(NORMAL);
        expect(status(`job-${to}`), to).toBe('payment_confirmed');
        expect(timesSent(t)).toBe(1);
      }
    });

    it(`${kind}: is confirmed if someone’s copy of it lands first: the worker has its fee`, async () => {
      for (const viaContract of [false, true]) {
        const t = make();
        firstInBlock([xtz(t)], { viaContract });
        pay(`job-${viaContract}`, t);
        await run(NORMAL);
        expect(status(`job-${viaContract}`)).toBe('payment_confirmed');
      }
    });

    it(`${kind}: the same if a node that’s behind is asked about the copy first`, async () => {
      const t = make();
      firstInBlock([xtz(t)]);
      let ours = 0;
      chain.afterSend = () => { ours = chain.level; };
      chain.afterAnswer = (name, level) => {
        if (name === 'getBlock' && level === ours && chain.level > ours) chain.fallBehind(5); // once we've seen ours fail
        if (name === 'readSet') chain.fallBehind(0);
      };
      pay('job-1', t);
      await run(MINUTE);
      expect(status('job-1')).toBe('payment_confirmed');
    });

    it(`${kind}: isn’t confirmed if its note is spent just before it’s included (as before)`, async () => {
      const t = make();
      firstInBlock([xtz(rivalOfLast())]);
      pay('job-1', t);
      await run(MINUTE);
      expect(status('job-1')).toBe('payment_failed');
    });

    it(`${kind}: isn’t confirmed after a lost reply and a restart if it failed, and other jobs ran`, async () => {
      const t = make();
      const rival = rivalOfLast();
      chain.sendResult = (s) => (s === t ? 'lostReply' : 'included');
      firstInBlock([xtz(rival)]);
      pay('job-1', t);
      await run(SECOND);
      await anotherJobRuns();
      startRelay();
      await run(MINUTE);
      expect(status('job-1')).toBe('payment_failed');
    });
  }

  it('can’t be faked by reusing outputs that are already on chain (as before)', async () => {
    const outputs = [id(60_000)];
    chain.fromSomeoneElse([xtz(tx({ outputs }))]);

    // It passes the check, then its note is spent elsewhere before it's sent...
    const fake1 = tx({ outputs });
    const rival1 = rivalOfLast();
    after('simulate', () => chain.fromSomeoneElse([xtz(rival1)]));
    pay('job-1', fake1);
    await run(ALL_RETRIES);
    expect(status('job-1')).toBe('payment_failed');

    // ...or before it's included, so it fails on chain.
    const fake2 = tx({ outputs });
    firstInBlock([xtz(rivalOfLast())]);
    pay('job-2', fake2);
    await run(ALL_RETRIES);
    expect(status('job-2')).toBe('payment_failed');
  });

  it('can’t be faked by hiding it in another job’s transaction', async () => {
    const fake = tx();
    const rival = rivalOfLast();
    const carrier = tx({ boundData: fake });
    chain.onEstimate = (s) => { if (s === fake) throw new Error('HTTP 503'); };
    pay('job-1', fake);
    await run(SECOND);
    submit('job-2', { txns: [carrier] });
    await run(SECOND);
    expect(status('job-2')).toBe('completed');
    chain.fromSomeoneElse([xtz(rival)]);
    await run(ALL_RETRIES);
    expect(status('job-1')).toBe('payment_failed');
  });

  it('can pay for only one job, even if it’s written in the other letter case', async () => {
    const t = tx();
    chain.onEstimate = (s, n) => { if (s === t && n === 1) throw new Error('HTTP 503'); };
    pay('job-1', t);
    await run(SECOND);
    pay('job-2', t.toUpperCase()); // before job 1's payment lands
    await run(ALL_RETRIES);
    expect(status('job-1')).toBe('payment_confirmed');
    expect(status('job-2')).toBe('payment_failed');
    expect(chain.sent).toEqual([t]);
  });

  it('must pay this worker the whole fee on chain, not just in the dry run', async () => {
    const t = tx();
    chain.sendResult = (s) => (s === t ? 'lostReply' : 'included');
    chain.beforeInclusion = () => { chain.pays = () => FEE_MUTEZ - 1; };
    pay('job-1', t);
    await run(ALL_RETRIES);
    expect(status('job-1')).not.toBe('payment_confirmed');
  });

  it('isn’t guessed at when the node can’t show the history, and recovers when it can', async () => {
    const t = tx();
    chain.sendResult = (s) => (s === t ? 'lostReply' : 'included');
    pay('job-1', t);
    await run(SECOND);
    await anotherJobRuns();
    chain.pass(50);
    chain.oldestLevel = chain.level;
    await run(ALL_RETRIES);
    expect(status('job-1')).toBe('verifying_payment');

    chain.oldestLevel = 0; // the operator switches to a node with more history
    startRelay();
    await run(SECOND);
    expect(status('job-1')).toBe('payment_confirmed');
  });

  it('that can no longer pay is refused on its next try (as before)', async () => {
    const t = tx();
    chain.onEstimate = (s) => {
      if (s !== t) return;
      chain.pays = () => 0;
      throw new Error('HTTP 503');
    };
    pay('job-1', t);
    await run(MINUTE);
    expect(status('job-1')).toBe('payment_failed');
  });

  it('can be retried for its own job after being consumed (as before)', async () => {
    const t = tx();
    chain.onEstimate = (_s, n) => { if (n === 1) throw new Error('HTTP 503'); };
    pay('job-1', t);
    await run(MINUTE);
    expect(status('job-1')).toBe('payment_confirmed');
    expect(timesSent(t)).toBe(1);
  });
});

it('a database from before failed sends were counted still works', async () => {
  const path = join(dir, 'old.db');
  const { default: Database } = await import('better-sqlite3');
  const old = new SqliteStore(path);
  old.init();
  old.close();
  const raw = new Database(path);
  raw.exec('ALTER TABLE work_queue DROP COLUMN failedSends');
  raw.close();
  const upgraded = new SqliteStore(path);
  upgraded.init();
  upgraded.createJob({
    jobId: 'j', paymentPoolIndex: 0, broadcastPoolIndex: 0, memo: 'm', jobSecretHash: 'h',
    expiresAt: 9e9, quotedFeeMutez: 1, quotedTxCount: 1, legacyQuote: false,
  });
  upgraded.enqueueWork({ taskId: 't', jobId: 'j', poolIndex: 0, kind: 'inject_payment', payloadJson: '{}' }, 'info_generated', 'queued');
  expect(upgraded.getWork('t')!.failedSends).toBe(0);
  upgraded.addFailedSend('t');
  expect(upgraded.getWork('t')!.failedSends).toBe(1);
  upgraded.close();
});
