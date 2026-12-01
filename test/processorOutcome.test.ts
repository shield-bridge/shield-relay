import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TransactionTooLargeError } from '../src/core/broadcast.js';
import type { ContractParams } from '../src/core/types.js';
import { Processor } from '../src/runtime/processor.js';
import { rehydrate } from '../src/runtime/rehydrate.js';
import { WorkerQueue } from '../src/runtime/workerQueue.js';
import { SqliteStore } from '../src/store/sqlite.js';
import { contractRejection, FakeChain, FEE_MUTEZ, saplingTx, XTZ_SET } from './fakeChain.js';

// Whole jobs through the real processor, queue, SQLite store and send code, against a
// simulated chain. A job's result must come from its own transaction. Every job on a worker
// uses the same counter, so the counter moving doesn't say which job moved it.

const SECOND = 1000;
const MINUTE = 60 * SECOND;

/** 32 bytes of hex, different for each n. */
const id = (n: number): string => n.toString(16).padStart(4, '0').repeat(16);
let nextId = 1;
/** A new transaction that spends its own note and creates one output. */
const tx = (opts: { nullifiers?: string[]; outputs?: string[]; boundData?: string } = {}): string => {
  const n = nextId++;
  return saplingTx({
    nullifiers: opts.nullifiers ?? [id(n)],
    outputs: opts.outputs ?? [id(n + 30_000)],
    boundData: opts.boundData ?? id(n),
  });
};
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

/** Start (or restart) the relay on the same database. */
function startRelay(): void {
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
    workers: [{ index: 0, tezosAddress: chain.worker, client: chain.client() }],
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
/** Include the pending operation the next time the node gets this kind of request. */
function landBefore(request: string): void {
  chain.onRequest = (name) => {
    if (name !== request) return;
    chain.onRequest = () => undefined;
    chain.includePending();
  };
}
/** The same, but just after the node answers it. */
function landAfter(request: string): void {
  chain.afterAnswer = (name) => {
    if (name !== request) return;
    chain.afterAnswer = () => undefined;
    chain.includePending();
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  Object.values(log).forEach((f) => f.mockClear());
  dir = mkdtempSync(join(tmpdir(), 'relay-outcome-'));
  store = new SqliteStore(join(dir, 'relay.db'));
  store.init();
  chain = new FakeChain();
  startRelay();
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a user transaction the contract rejects', () => {
  it('is never reported as completed, even if another job moves the worker’s counter', async () => {
    const bad = tx();
    chain.refuses = (t) => t === bad;
    submit('job-1', { txns: [bad] });
    await run(SECOND);
    await anotherJobRuns();
    await run(2 * MINUTE);
    expect(status('job-1')).toBe('user_tx_failed');
    expect(timesSent(bad)).toBe(0);
  });

  it('is reported as failed after its usual retries, and an operator can retry it', async () => {
    const bad = tx();
    chain.refuses = () => true;
    submit('job-1', { txns: [bad] });
    await run(30 * SECOND);
    expect(status('job-1')).toBe('injecting_user_tx'); // still trying
    await run(MINUTE);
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
    submit('job-1', [{ txns: [tx()] }, { contract: 'KT1Token', token_id: 0, txns: [tx()] }]);
    await run(2 * MINUTE);
    expect(status('job-1')).toBe('user_tx_failed');
  });

  for (const [kind, make] of KINDS) {
    it(`${kind}: is reported as failed if another transaction already spent its note`, async () => {
      const spent = make();
      chain.fromSomeoneElse([{ set: XTZ_SET, txns: [tx({ nullifiers: [id(nextId - 1)] })] }]);
      submit('job-1', { txns: [spent] });
      await run(2 * MINUTE);
      expect(status('job-1')).toBe('user_tx_failed');
      expect(timesSent(spent)).toBe(0);
    });

    it(`${kind}: the same if an earlier try might have sent it, because now it never can land`, async () => {
      const t = make();
      const spendsItsNote = tx({ nullifiers: [id(nextId - 1)] });
      chain.sendResult = () => 'notSent';
      submit('job-1', { txns: [t] });
      await run(SECOND);
      chain.fromSomeoneElse([{ set: XTZ_SET, txns: [spendsItsNote] }]);
      await run(2 * MINUTE);
      expect(status('job-1')).toBe('user_tx_failed');
    });
  }

  it('is left to recover while the relay’s own node is behind (as before)', async () => {
    for (const age of [50 * SECOND, 10 * MINUTE]) {
      chain.headAgeMs = age; // it might not have a block this transaction was built on
      chain.refuses = () => true;
      submit(`job-${age}`, { txns: [tx()] });
      await run(2 * MINUTE);
      expect(status(`job-${age}`)).toBe('injecting_user_tx');

      chain.headAgeMs = 4 * SECOND; // the node catches up, and the relay restarts
      chain.refuses = () => false;
      startRelay();
      await run(SECOND);
      expect(status(`job-${age}`)).toBe('completed');
    }
  });

  it('gives a reason people can understand', async () => {
    const reason = async (jobId: string): Promise<string | null> => {
      await run(2 * MINUTE);
      expect(status(jobId)).toBe('user_tx_failed');
      return store.getJob(jobId)!.errorMessage;
    };
    chain.refuses = () => true;
    submit('job-rejected', { txns: [tx()] });
    expect(await reason('job-rejected')).toBe('The contract rejected this transaction, so it was never sent ({"prim":"Unit"}).');

    chain.refuses = () => false;
    chain.fromSomeoneElse([{ set: XTZ_SET, txns: [tx({ nullifiers: [id(61_000)] })] }]);
    submit('job-spent', { txns: [tx({ nullifiers: [id(61_000)] })] });
    expect(await reason('job-spent')).toContain('already been spent');

    chain.onEstimate = () => { throw new TransactionTooLargeError('It needs too much gas.'); };
    submit('job-large', { txns: [tx()] });
    expect(await reason('job-large')).toBe('It needs too much gas.');
  });

  it('is left to recover if the last error was something else (as before)', async () => {
    chain.onEstimate = (_t, n) => {
      if (n === 8) {
        let failures = 1; // the last try fails before it gets this far
        chain.onRequest = () => { if (failures-- > 0) throw new Error('HTTP 503'); };
      }
      throw contractRejection();
    };
    submit('job-1', { txns: [tx()] });
    await run(2 * MINUTE);
    expect(status('job-1')).toBe('injecting_user_tx');
  });

  it('goes through if a later try is accepted, such as once the node catches up (as before)', async () => {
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
    chain.refuses = () => true; // a temporary refusal: its note isn't spent
    await run(5 * MINUTE);
    expect(status('job-1')).toBe('injecting_user_tx');

    chain.refuses = () => false;
    chain.includePending(); // and it does land
    startRelay();
    await run(SECOND);
    expect(status('job-1')).toBe('completed');
    expect(timesSent(t)).toBe(1);
  });

  it('is completed if it was rejected only because it has already been applied', async () => {
    const t = tx();
    chain.fromSomeoneElse([{ set: XTZ_SET, txns: [t] }]);
    submit('job-1', { txns: [t] });
    await run(2 * MINUTE);
    expect(status('job-1')).toBe('completed');
    expect(timesSent(t)).toBe(0);
  });
});

describe('a user transaction that was sent', () => {
  it('is completed normally, with one send each (as before)', async () => {
    const batch = [{ txns: [tx()] }, { contract: 'KT1Token', token_id: 0, txns: [tx()] }];
    for (const [i, body] of [{ txns: [tx()] }, { txns: [tx({ outputs: [] })] }, { txns: [tx(), tx()] }, batch].entries()) {
      submit(`job-${i}`, body);
      await run(SECOND);
      expect(status(`job-${i}`)).toBe('completed');
      expect(store.getJob(`job-${i}`)!.userTxHash).toBe(`op${i + 1}`);
    }
    expect(chain.sent).toHaveLength(4);
  });

  for (const [kind, make] of KINDS) {
    it(`${kind}: is reported as failed, not completed, if it was included but failed`, async () => {
      const t = make();
      const spendsItsNote = tx({ nullifiers: [id(nextId - 1)] });
      chain.beforeInclusion = () => chain.fromSomeoneElse([{ set: XTZ_SET, txns: [spendsItsNote] }]);
      submit('job-1', { txns: [t] });
      await run(MINUTE);
      expect(status('job-1')).toBe('user_tx_failed');
      expect(timesSent(t)).toBe(1); // no more gas spent on it
    });

    for (const result of ['lostReply', 'confirmationFails'] as const) {
      it(`${kind}: isn’t sent again after ${result}, even if other jobs run first (as before)`, async () => {
        const t = make();
        chain.sendResult = (s) => (s === t ? result : 'included');
        submit('job-1', { txns: [t] });
        await run(SECOND);
        expect(status('job-1')).toBe('injecting_user_tx');
        await anotherJobRuns();
        await run(MINUTE);
        expect(status('job-1')).toBe('completed');
        expect(timesSent(t)).toBe(1);
      });

      it(`${kind}: is found after ${result} and a restart, however long that takes (as before)`, async () => {
        const t = make();
        chain.sendResult = (s) => (s === t ? result : 'included');
        submit('job-1', { txns: [t] });
        await run(SECOND);
        chain.pass(5000);
        startRelay();
        await run(SECOND);
        expect(status('job-1')).toBe('completed');
        expect(timesSent(t)).toBe(1);
      });
    }

    it(`${kind}: is found after a registry command used the pinned counter (as before)`, async () => {
      const t = make();
      chain.sendResult = () => 'lostReply';
      chain.onEstimate = () => chain.registryCommand(); // after the pin, before it's signed
      submit('job-1', { txns: [t] });
      await run(MINUTE);
      expect(status('job-1')).toBe('completed');
      expect(timesSent(t)).toBe(1);
    });

    it(`${kind}: is found even if it lands just after a retry looked for it`, async () => {
      for (const request of ['getContract', 'getSaplingDiff', 'estimate']) {
        const t = make();
        chain.sendResult = (s) => (s === t ? 'pending' : 'included');
        submit(`job-${request}`, { txns: [t] });
        await run(SECOND);
        landAfter(request);
        await run(2 * MINUTE);
        expect(status(`job-${request}`), request).toBe('completed');
        expect(timesSent(t)).toBe(1);
      }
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
      expect(timesSent(t)).toBe(1); // before the fix: 0, but still "completed"
    });
  }

  for (const [kind, make] of KINDS) {
    it(`${kind}: is still found after a switch to a node that’s behind, and back (as before)`, async () => {
      const t = make();
      for (let i = 0; i < 20; i++) chain.registryCommand();
      chain.sendResult = (s) => (s === t ? 'lostReply' : 'included');
      submit('job-1', { txns: [t] });
      await run(SECOND);
      chain.fallBehind(21);
      await run(10 * SECOND);
      expect(status('job-1')).toBe('injecting_user_tx');
      chain.fallBehind(0);
      await run(MINUTE);
      expect(status('job-1')).toBe('completed');
      expect(timesSent(t)).toBe(1);
    });
  }

  it('is completed if it failed only because another operation applied it first (as before)', async () => {
    const t = tx();
    chain.beforeInclusion = () => chain.fromSomeoneElse([{ set: XTZ_SET, txns: [t] }]);
    submit('job-1', { txns: [t] });
    await run(SECOND);
    expect(status('job-1')).toBe('completed');
  });

  it('isn’t decided while the node can’t answer: the relay checks again later', async () => {
    const t = tx();
    chain.onRequest = (name) => { if (name === 'getBlock' || name === 'getSaplingDiff') throw new Error('HTTP 503'); };
    submit('job-1', { txns: [t] });
    await run(10 * SECOND);
    expect(status('job-1')).toBe('injecting_user_tx');
    chain.onRequest = () => undefined;
    await run(10 * SECOND);
    expect(status('job-1')).toBe('completed');
    expect(timesSent(t)).toBe(1);
  });

  it('is completed if a reorg moved it to another block (as before)', async () => {
    chain.sendResult = () => 'moved';
    submit('job-1', { txns: [tx()] });
    await run(SECOND);
    expect(status('job-1')).toBe('completed');
  });

  for (const [kind, make] of KINDS) {
    it(`${kind}: isn’t decided if a reorg drops it from its block, until it lands`, async () => {
      const t = make();
      chain.sendResult = () => 'dropped';
      submit('job-1', { txns: [t] });
      await run(10 * SECOND);
      expect(status('job-1')).toBe('injecting_user_tx');
      chain.includePending();
      await run(10 * SECOND);
      expect(status('job-1')).toBe('completed');
      expect(timesSent(t)).toBe(1);
    });
  }

  it('isn’t called failed just because its block doesn’t show the result (as before)', async () => {
    const t = tx();
    chain.onRequest = (name) => { if (name === 'getBlock') chain.dropResults(chain.level); };
    submit('job-1', { txns: [t] });
    await run(SECOND);
    expect(status('job-1')).toBe('completed'); // its notes and outputs are on chain
  });
});

describe('node errors before a user transaction is sent', () => {
  it('one error at the first step no longer fails the paid job', async () => {
    let failures = 1;
    chain.onRequest = () => { if (failures-- > 0) throw new Error('HTTP 503'); };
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
    chain.onRequest = () => { throw new Error('HTTP 503'); };
    submit('job-1', { txns: [tx()] });
    await run(5 * MINUTE);
    expect(status('job-1')).toBe('user_tx_failed');
    expect(chain.sent).toHaveLength(0);
  });

  it('a long outage at a later step is left to recover on restart (as before)', async () => {
    const t = tx();
    chain.onEstimate = () => { throw new Error('HTTP 503'); };
    submit('job-1', { txns: [t] });
    await run(5 * MINUTE);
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
    await run(5 * MINUTE);
    expect(status('job-1')).toBe('injecting_user_tx');
    chain.onEstimate = () => undefined;
    startRelay();
    await run(SECOND);
    expect(status('job-1')).toBe('completed');
  });
});

describe('a fee payment', () => {
  for (const [kind, make] of KINDS) {
    it(`${kind}: is confirmed normally, with one send (as before)`, async () => {
      const t = make();
      pay('job-1', t);
      await run(SECOND);
      expect(status('job-1')).toBe('payment_confirmed');
      expect(timesSent(t)).toBe(1);
    });

    it(`${kind}: isn’t confirmed because another job moved the counter, if it was never sent`, async () => {
      const t = make();
      chain.onEstimate = (s) => { if (s === t) throw contractRejection(); };
      pay('job-1', t);
      await run(SECOND);
      await anotherJobRuns();
      await run(5 * MINUTE);
      expect(status('job-1')).not.toBe('payment_confirmed');
      expect(timesSent(t)).toBe(0);
      expect(() => relay.submitUserTransaction('job-1', undefined, { txns: [tx()] })).toThrow(/not confirmed/);
    });

    for (const result of ['lostReply', 'confirmationFails'] as const) {
      it(`${kind}: is confirmed after ${result}, other jobs and a restart (as before)`, async () => {
        const t = make();
        chain.sendResult = (s) => (s === t ? result : 'included');
        pay('job-1', t);
        await run(SECOND);
        expect(status('job-1')).toBe('verifying_payment');
        await anotherJobRuns();
        chain.pass(5000);
        startRelay();
        await run(SECOND);
        expect(status('job-1')).toBe('payment_confirmed');
        expect(timesSent(t)).toBe(1);
      });
    }

    it(`${kind}: is found after a registry command used the pinned counter (as before)`, async () => {
      const t = make();
      chain.sendResult = () => 'lostReply';
      chain.onEstimate = () => chain.registryCommand(); // after the pin, before it's signed
      pay('job-1', t);
      await run(MINUTE);
      expect(status('job-1')).toBe('payment_confirmed');
      expect(timesSent(t)).toBe(1);
    });

    it(`${kind}: isn’t failed if it lands while a retry is checking it`, async () => {
      for (const [when, land] of [
        ['before it’s prepared', () => landBefore('prepare')],
        ['before the check', () => landBefore('simulate')],
        ['after the check', () => landAfter('simulate')],
        ['before the send', () => landBefore('preapply')],
      ] as const) {
        const t = make();
        chain.sendResult = (s) => (s === t ? 'pending' : 'included');
        pay(`job-${when}`, t);
        await run(SECOND);
        land();
        await run(2 * MINUTE);
        expect(status(`job-${when}`), when).toBe('payment_confirmed');
        expect(timesSent(t)).toBe(1);
      }
    });

    it(`${kind}: is still found after a switch to a node that’s behind, and back (as before)`, async () => {
      const t = make();
      for (let i = 0; i < 20; i++) chain.registryCommand();
      chain.sendResult = (s) => (s === t ? 'lostReply' : 'included');
      pay('job-1', t);
      await run(SECOND);
      chain.fallBehind(21);
      await run(10 * SECOND);
      expect(status('job-1')).toBe('verifying_payment');
      chain.fallBehind(0);
      await run(MINUTE);
      expect(status('job-1')).toBe('payment_confirmed');
      expect(timesSent(t)).toBe(1);
    });

    it(`${kind}: isn’t failed if a reorg moves it or drops it from its block`, async () => {
      for (const result of ['moved', 'dropped'] as const) {
        const t = make();
        chain.sendResult = () => result;
        pay(`job-${result}`, t);
        await run(10 * SECOND);
        expect(status(`job-${result}`), result).toBe(result === 'moved' ? 'payment_confirmed' : 'verifying_payment');
        chain.includePending();
        await run(10 * SECOND);
        expect(status(`job-${result}`), result).toBe('payment_confirmed');
        expect(timesSent(t)).toBe(1);
      }
    });

    it(`${kind}: isn’t confirmed if it was included but failed (as before)`, async () => {
      const t = make();
      const spendsItsNote = tx({ nullifiers: [id(nextId - 1)] });
      chain.beforeInclusion = () => chain.fromSomeoneElse([{ set: XTZ_SET, txns: [spendsItsNote] }]);
      pay('job-1', t);
      await run(MINUTE);
      expect(status('job-1')).toBe('payment_failed');
    });

    it(`${kind}: isn’t confirmed after a crash if it was included but failed, and other jobs ran`, async () => {
      const t = make();
      const spendsItsNote = tx({ nullifiers: [id(nextId - 1)] });
      chain.sendResult = (s) => (s === t ? 'lostReply' : 'included');
      chain.beforeInclusion = (s) => { if (s === t) chain.fromSomeoneElse([{ set: XTZ_SET, txns: [spendsItsNote] }]); };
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
    chain.fromSomeoneElse([{ set: XTZ_SET, txns: [tx({ outputs })] }]);
    const fake = tx({ nullifiers: [id(60_001)], outputs });
    const elsewhere = tx({ nullifiers: [id(60_001)] });

    // Passes the check, then its note is spent elsewhere before it's sent.
    chain.afterAnswer = (name) => {
      if (name !== 'simulate') return;
      chain.afterAnswer = () => undefined;
      chain.fromSomeoneElse([{ set: XTZ_SET, txns: [elsewhere] }]);
    };
    pay('job-1', fake);
    await run(5 * MINUTE);
    expect(status('job-1')).toBe('payment_failed');

    // Or before it's included, so it fails on chain.
    const fake2 = tx({ nullifiers: [id(60_002)], outputs });
    chain.beforeInclusion = () =>
      chain.fromSomeoneElse([{ set: XTZ_SET, txns: [tx({ nullifiers: [id(60_002)] })] }]);
    pay('job-2', fake2);
    await run(5 * MINUTE);
    expect(status('job-2')).toBe('payment_failed');
  });

  it('can’t be faked by hiding it in another job’s transaction', async () => {
    const fake = tx();
    const elsewhere = tx({ nullifiers: [id(nextId - 1)] });
    const carrier = tx({ boundData: fake });
    chain.onEstimate = (s) => { if (s === fake) throw new Error('HTTP 503'); };
    pay('job-1', fake);
    await run(SECOND);
    submit('job-2', { txns: [carrier] });
    await run(SECOND);
    expect(status('job-2')).toBe('completed');
    chain.fromSomeoneElse([{ set: XTZ_SET, txns: [elsewhere] }]);
    await run(5 * MINUTE);
    expect(status('job-1')).toBe('payment_failed');
  });

  it('can pay for only one job, even if it’s written in the other letter case', async () => {
    const t = tx();
    chain.onEstimate = (s, n) => { if (s === t && n === 1) throw new Error('HTTP 503'); };
    pay('job-1', t);
    await run(SECOND);
    pay('job-2', t.toUpperCase()); // before job 1's payment lands
    await run(5 * MINUTE);
    expect(status('job-1')).toBe('payment_confirmed');
    expect(status('job-2')).toBe('payment_failed');
    expect(chain.sent).toEqual([t]);
  });

  it('must pay the whole fee on chain, not only in the check before it was sent', async () => {
    const t = tx();
    chain.sendResult = (s) => (s === t ? 'lostReply' : 'included');
    chain.beforeInclusion = () => { chain.pays = () => FEE_MUTEZ - 1; };
    pay('job-1', t);
    await run(5 * MINUTE);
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
    await run(5 * MINUTE);
    expect(status('job-1')).toBe('verifying_payment');

    chain.oldestLevel = 0; // the operator switches to a node with more history
    startRelay();
    await run(SECOND);
    expect(status('job-1')).toBe('payment_confirmed');
  });

  it('that can no longer pay is refused on its next try (as before)', async () => {
    const t = tx();
    chain.onEstimate = (s) => { if (s === t) { chain.pays = () => 0; throw contractRejection(); } };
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
