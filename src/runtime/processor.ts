import { randomInt, randomUUID } from 'node:crypto';
import type { Config } from '../config/schema.js';
import type { Store } from '../store/index.js';
import type { Worker } from '../sapling/pool.js';
import type { Logger } from '../observability/logger.js';
import type { Metrics } from '../observability/metrics.js';
import type { ContractParams } from '../core/types.js';
import { WorkerQueue } from './workerQueue.js';
import { HttpError } from '../server/errors.js';
import { frame, type StatusFrame } from '../server/statusFrames.js';
import { toWireStatus } from '../core/jobs.js';
import { generateJobSecret, generateMemo, hashJobSecret, checkJobSecret } from '../server/auth.js';
import { broadcastPayment, verifyPaymentUnshield, sumAppliedTransfersTo, paymentDigest } from '../core/payment.js';
import { injectUserTransaction } from '../core/inject.js';
import { readHead, type Head } from '../core/blocks.js';
import { TransactionTooLargeError } from '../core/broadcast.js';
import { isRejectedAt, isTransactionRejected, paymentState, transactionStates } from '../core/outcome.js';
import { quoteFee, checkSubmittedTxCount } from '../core/feeSchedule.js';
import { readCounter, classifyTaskError, type TaskErrorAction } from './reconcile.js';

const HEX = /^[0-9a-fA-F]+$/;
const MAX_TXN_HEX = 100_000;
const MAX_TX_COUNT = 256; // sanity bound on a fee quote request
// Hard backstop on sapling txns the relay will inject in ONE Phase-2 op, independent
// of the fee config. The client's BATCH_MAX_ITEMS is 10; this leaves headroom for
// note-management splits while bounding worst-case storage-burn loss from abuse.
const MAX_INJECT_TXS = 32;
// Post-broadcast auto-reconcile budget. An UNKNOWN error AFTER a broadcast (e.g. an RPC
// blip during the applied-check) must never terminal-fail the job — the op may have
// landed. We re-enqueue to look for it on chain (see outcome.ts), bounded so a sustained
// outage doesn't spin forever; after the cap the task is PARKED (left non-terminal + the
// job in-progress) so a restart's rehydrate finishes it — it is never flipped to *_failed
// on a guess. See classifyTaskError, and settleUserTx for the user's transaction.
const MAX_POST_BROADCAST_RECONCILE_TRIES = 8;
const RECONCILE_RETRY_DELAY_MS = 4000;
// More tries for a user's transaction if checking its final state fails, so one failed
// request doesn't leave a job stuck that the chain can settle.
const EXTRA_SETTLE_TRIES = 4;
// Send a user's transaction again if its operation fails on chain while its notes are
// unspent, such as when it needed more gas than its limit. But stop after this many
// failures. Each one costs gas, and a token contract can be written to pass every dry run
// and then fail.
const MAX_FAILED_SENDS = 2;
// For errors that aren't about the transaction itself. Their text can include the node's
// address, and any API key in it, so it only goes in the log.
const RELAY_PROBLEM = "The relay had a problem and couldn't send this.";

export interface ProcessorDeps {
  config: Config;
  store: Store;
  queue: WorkerQueue;
  workers: Worker[];
  logger: Logger;
  metrics: Metrics;
}

/**
 * The orchestration layer: maps the three wire endpoints onto durable state +
 * per-worker queue + core chain ops. Every status transition is persisted to the
 * Store; the client reads them by polling GET /status (the single status transport).
 *
 * Crash-safety: the submit endpoints write a durable work_queue row BEFORE the
 * 2xx, and `runTask` is restart-safe — a counter pinned before `.send()` marks a task
 * that may have been sent, so a re-run looks for it on chain before sending it again.
 */
export class Processor {
  constructor(private readonly d: ProcessorDeps) {}

  // In-memory count of auto-reconcile re-enqueues per task, and when its first error
  // happened (bounds the retry loop without a schema change; resets on restart, where
  // rehydrate gives a fresh budget). Cleared once the task settles.
  private readonly reconcileTries = new Map<string, { count: number; since: number }>();

  // ── /get-worker-info ──────────────────────────────────────────────────────
  getWorkerInfo(txCountRaw?: unknown) {
    const txCount = this.parseTxCount(txCountRaw);
    const n = this.d.workers.length;
    // COUPLED phases: one worker both receives the fee (Phase 1) and broadcasts the user's op
    // (Phase 2). This is deliberate. The distinct-worker alternative unlinks the fee-payment from
    // the broadcast on-chain, but it makes the fee land on tz1 A while gas is spent from tz1 B, so
    // worker balances DRIFT (payment workers fatten, broadcast workers starve) and a broadcast
    // worker that runs dry mid-burst fails live jobs — the "balance problem". Coupling makes each
    // job SELF-FUNDING (fee in, gas out, same tz1, net-positive), which is what lets a single
    // container run unattended. The user's wallet is hidden either way (the relay broadcasts, not
    // the user); what we give up is traffic-analysis resistance on the relay's OWN ops. Multiple
    // workers still run distinct JOBS in parallel — only the two phases of one job share a tz1.
    const paymentPoolIndex = randomInt(n);
    const broadcastPoolIndex = paymentPoolIndex;

    const jobId = `job-${randomUUID()}`;
    // Vestigial per-job token. The unshield-payment protocol uses NO memo (an unshield
    // can't carry one); this only satisfies the legacy `jobs.memo NOT NULL` column on
    // pre-release DBs and is never returned on the wire or used in verification.
    const memo = generateMemo();
    const jobSecret = generateJobSecret();
    const expiresAt = Math.floor(Date.now() / 1000) + this.d.config.JOB_TTL_SECONDS;

    // txCount present → scheduled quote; absent → legacy flat (PAYMENT_AMOUNT). The
    // quote is BINDING and durable: Phase 1 verifies against it (restart-safe).
    const quotedFeeMutez =
      txCount == null ? this.d.config.PAYMENT_AMOUNT_MUTEZ : quoteFee(txCount, this.d.config.fee);

    this.d.store.createJob({
      jobId,
      paymentPoolIndex,
      broadcastPoolIndex,
      memo,
      jobSecretHash: hashJobSecret(jobSecret),
      expiresAt,
      quotedFeeMutez: Number(quotedFeeMutez),
      quotedTxCount: txCount ?? null,
      legacyQuote: txCount == null,
    });

    return {
      jobId,
      workerIndex: paymentPoolIndex,
      // The worker's PUBLIC tz1: the client builds an unshield of the fee to it, and
      // the relay verifies that payout (no memo, no shielded transfer). `paymentMode`
      // lets a client distinguish this from a legacy shielded-transfer relay whose
      // `address` is a zet1 sapling address.
      address: this.d.workers[paymentPoolIndex]!.tezosAddress,
      paymentMode: 'unshield' as const,
      paymentAmount: String(Number(quotedFeeMutez) / 1_000_000), // the QUOTED amount
      quotedTxCount: txCount ?? null,
      // Lets a schedule-aware client preview fees before building a batch.
      feeSchedule: {
        baseMutez: Number(this.d.config.fee.baseMutez),
        perTxMutez: Number(this.d.config.fee.perTxMutez),
        quantumMutez: Number(this.d.config.fee.quantumMutez),
      },
      jobSecret,
    };
  }

  // ── GET /status/:jobId ─────────────────────────────────────────────────────
  /**
   * Read-only status, jobSecret-gated — THE status transport the client polls. An
   * unauthorized or unknown jobId gets `not_found` (revealing nothing more), and a
   * pre-payment `info_generated` job is also `not_found` on the wire (that internal
   * state is never exposed).
   */
  getStatus(jobId: string, jobSecret: string | undefined): StatusFrame {
    const job = this.d.store.getJob(jobId);
    const check = checkJobSecret(jobSecret, job?.jobSecretHash, this.d.config.REQUIRE_JOB_SECRET);
    if (check !== 'ok') return frame(jobId, 'not_found', { error: 'unauthorized' });
    if (!job) return frame(jobId, 'not_found');
    const wire = toWireStatus(job.status);
    if (!wire) return frame(jobId, 'not_found');
    return frame(jobId, wire, {
      opHash: job.userTxHash ?? undefined,
      // Older versions could save a node's address in here.
      error: job.errorMessage?.replace(/https?:\/\/\S+/g, '(node)'),
    });
  }

  private parseTxCount(raw: unknown): number | undefined {
    if (raw === undefined || raw === null) return undefined; // legacy: no quote requested
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > MAX_TX_COUNT) {
      throw new HttpError(400, `Invalid txCount: must be an integer in [1, ${MAX_TX_COUNT}].`);
    }
    return raw;
  }

  // ── /submit-payment ───────────────────────────────────────────────────────
  submitPayment(jobId: string, jobSecret: string | undefined, payment: ContractParams) {
    const job = this.requireJob(jobId);
    this.assertSecret(jobSecret, job.jobSecretHash);
    if (job.status !== 'info_generated') {
      throw new HttpError(409, `Invalid job status: ${job.status}. Already submitted?`);
    }
    // A legitimate Phase-1 payment is EXACTLY one unshield to the worker's tz1
    // (client: generatePaymentParams → one tx). Capping at 1 stops a griefer from
    // stuffing extra sapling txns into the payment for the relay to broadcast at
    // storage-burn cost while only the worker-bound output clears verification.
    this.validateTxns(payment?.txns, 1);

    const taskId = randomUUID();
    const seq = this.d.store.enqueueWork(
      { taskId, jobId, poolIndex: job.paymentPoolIndex, kind: 'inject_payment', payloadJson: JSON.stringify(payment) },
      'info_generated',
      'queued',
    );
    if (seq === null) throw new HttpError(409, 'Job status changed (concurrent submit).');

    this.dispatch(job.paymentPoolIndex, taskId);
    return { jobId, status: 'queued', message: 'Payment queued for verification.' };
  }

  // ── /submit-user-transaction ──────────────────────────────────────────────
  submitUserTransaction(
    jobId: string,
    jobSecret: string | undefined,
    userTransaction: ContractParams | ContractParams[],
  ) {
    const job = this.requireJob(jobId);
    this.assertSecret(jobSecret, job.jobSecretHash);
    if (job.status === 'completed' || job.status === 'injecting_user_tx') {
      throw new HttpError(409, 'Job already consumed.');
    }
    if (job.status !== 'payment_confirmed') {
      throw new HttpError(409, `Payment not confirmed yet (status: ${job.status}).`);
    }
    const arr = Array.isArray(userTransaction) ? userTransaction : [userTransaction];
    for (const t of arr) this.validateTxns(t?.txns, MAX_INJECT_TXS);

    const actualTxCount = arr.reduce((acc, t) => acc + (Array.isArray(t?.txns) ? t.txns.length : 0), 0);
    // Hard absolute backstop, independent of fee config (stops a cost-bomb even on
    // a dark/legacy relay with no economic cap configured).
    if (actualTxCount > MAX_INJECT_TXS) {
      throw new HttpError(400, `Batch too large: ${actualTxCount} sapling txns exceeds the ${MAX_INJECT_TXS} hard limit.`);
    }

    // Enforce the paid fee covers the submitted size — BEFORE injection, so a
    // quote-1-submit-10 dodge is rejected without spending the relay's gas. The
    // fee was already paid (Phase 1), so a too-low quote forfeits it (FEE_SCHEDULE §3.3).
    const check = checkSubmittedTxCount(
      actualTxCount,
      { legacyQuote: Boolean(job.legacyQuote), quotedTxCount: job.quotedTxCount },
      this.d.config.legacyFlatMaxTxs,
    );
    if (!check.ok) throw new HttpError(402, check.reason);

    const taskId = randomUUID();
    const seq = this.d.store.enqueueWork(
      { taskId, jobId, poolIndex: job.broadcastPoolIndex, kind: 'inject_user_tx', payloadJson: JSON.stringify(userTransaction) },
      'payment_confirmed',
      'injecting_user_tx',
    );
    if (seq === null) throw new HttpError(409, 'Job already consumed (concurrent submit).');

    this.dispatch(job.broadcastPoolIndex, taskId);
    return { jobId, status: 'injecting_user_tx', message: 'User transaction queued for injection.' };
  }

  // ── task execution (shared by submit + boot re-hydration) ──────────────────
  /** Enqueue a task body onto its worker's serial chain. */
  private dispatch(poolIndex: number, taskId: string): void {
    this.d.queue
      .enqueue(poolIndex, () => this.runTask(taskId))
      .catch((e: unknown) => this.d.logger.error({ taskId, err: String(e) }, 'task crashed'));
  }

  /** Run a durable work item to completion. Restart-safe + idempotent. Public so
   *  boot re-hydration can re-enqueue it on the right worker. */
  async runTask(taskId: string): Promise<void> {
    const work = this.d.store.getWork(taskId);
    if (!work || work.state === 'done' || work.state === 'failed') return;
    if (work.kind === 'inject_payment') return this.runPayment(taskId);
    if (work.kind === 'inject_user_tx') return this.runInject(taskId);
  }

  private async runPayment(taskId: string): Promise<void> {
    const work = this.d.store.getWork(taskId);
    if (!work) return;
    const job = this.d.store.getJob(work.jobId);
    if (!job) return;
    const worker = this.d.workers[work.poolIndex]!;

    try {
      this.d.store.setWorkState(taskId, 'running');
      this.d.store.setJobStatus(job.jobId, 'verifying_payment');

      const payment = JSON.parse(work.payloadJson) as ContractParams;

      // Binding fee this payment must clear (legacy or scheduled quote; the fallback
      // covers a pre-fee-schedule job row with a null quote).
      const expectedMutez = BigInt(job.quotedFeeMutez ?? Number(this.d.config.PAYMENT_AMOUNT_MUTEZ));

      // If an earlier try may have sent this payment, first check whether it went through.
      const head = work.broadcastState === 'none' ? undefined : await readHead(worker.client);
      const landed = head !== undefined && (await this.paymentLanded(worker, payment, expectedMutez, head));

      if (!landed) {
        // ── THE FIREWALL: verify BEFORE broadcast ─────────────────────────────
        // Simulate the submitted op and require it unshields >= the binding fee to
        // THIS worker's own tz1. An op that pays anyone else (or pays nothing) is
        // rejected here, having spent zero gas — a dry run, not a broadcast. This is
        // what stops a hijacker getting the relay to inject an op of their choosing
        // for free.
        //
        // After checking whether it landed, use that same block. Once a payment lands, it
        // can't pass this again, so on a newer block it could fail just for that.
        const { ok, receivedMutez } = await verifyPaymentUnshield(
          worker.client,
          this.d.config.factoryContract,
          payment,
          worker.tezosAddress,
          expectedMutez,
          head?.hash,
        );
        if (!ok) {
          // An earlier try may have sent it, and a node that's behind might not have what
          // it was built on yet. So only a block from after that try can rule it out.
          const firstTry = this.d.store.paymentConsumedAt(paymentDigest(payment));
          if (head && !(firstTry !== undefined && head.time > firstTry)) {
            throw new Error("The node is behind: its newest block isn't from after this payment's first try.");
          }
          return this.failPayment(
            taskId,
            job.jobId,
            `Payment verification failed: unshield pays ${receivedMutez} mutez to the worker, need >= ${expectedMutez}.`,
          );
        }

        // Atomic replay guard — consume the exact payment bytes BEFORE broadcast, so
        // two concurrent jobs race on this insert (not on the chain). Same-job
        // idempotent → safe to re-run on a crash-resume that didn't yet broadcast.
        if (!this.d.store.tryConsumePaymentDigest(paymentDigest(payment), job.jobId)) {
          this.d.metrics.paymentReplayRejected.inc();
          return this.failPayment(taskId, job.jobId, 'Payment already consumed (replay).');
        }

        const stopTimer = this.d.metrics.broadcast.startTimer({ kind: 'payment' });
        const counter = await readCounter(worker.client, worker.tezosAddress);
        this.d.store.setBroadcasting(taskId, counter); // pin BEFORE send
        const sent = await broadcastPayment(
          worker.client,
          this.d.config.factoryContract,
          payment,
          this.d.config.CONFIRMATIONS_PHASE1,
          (opHash) => {
            this.d.store.setBroadcast(taskId, opHash);
            this.d.store.setJobStatus(job.jobId, 'verifying_payment', { paymentTxHash: opHash });
          },
        );
        stopTimer();

        // Post-confirmation applied-check — closes the proof-malleability race. The
        // pre-broadcast simulation can't see a same-note double-spend that two workers
        // both pass; the LOSER lands on-chain as `failed`, and pays nothing. But if
        // someone copied this exact payment and theirs landed first, ours fails even
        // though the fee was paid, so check for that before failing it.
        const paidMutez = sumAppliedTransfersTo(sent.contents, worker.tezosAddress);
        if (
          paidMutez < expectedMutez &&
          !(await this.paymentLanded(worker, payment, expectedMutez, await readHead(worker.client, sent.level)))
        ) {
          return this.failPayment(
            taskId,
            job.jobId,
            `Payment op ${sent.hash} did not apply / underpaid on-chain (${paidMutez} mutez to the worker, need >= ${expectedMutez}).`,
          );
        }
      }

      this.reconcileTries.delete(taskId);
      this.d.store.completeWork(taskId, job.jobId, 'payment_confirmed');
      this.d.metrics.jobs.inc({ status: 'payment_confirmed' });
      this.d.logger.info({ jobId: job.jobId }, 'payment confirmed');
    } catch (e) {
      // UNKNOWN error: terminal-fail only if nothing was broadcast; otherwise reconcile
      // (the broadcast may have landed — never report a false payment_failed).
      await this.onTaskError('inject_payment', taskId, job.jobId, work.poolIndex, e);
    }
  }

  /** By `head`, had this payment gone through (whoever sent it) and paid this worker its fee? */
  private async paymentLanded(
    worker: Worker,
    payment: ContractParams,
    expectedMutez: bigint,
    head: Head,
  ): Promise<boolean> {
    const { client, tezosAddress } = worker;
    const { state, receivedMutez } = await paymentState(
      client,
      this.d.config.factoryContract,
      payment,
      tezosAddress,
      head,
    );
    return state === 'applied' && receivedMutez >= expectedMutez;
  }

  /** Mark a payment terminally failed for a KNOWN failure (verification / applied-check
   *  said no). Distinct from onTaskError, which handles UNKNOWN thrown errors. */
  private failPayment(taskId: string, jobId: string, msg: string): void {
    this.failTask('inject_payment', taskId, jobId, msg);
  }

  private completeUserTx(taskId: string, jobId: string, opHash: string): void {
    this.reconcileTries.delete(taskId);
    this.d.store.completeWork(taskId, jobId, 'completed', opHash);
    this.d.metrics.jobs.inc({ status: 'completed' });
    this.d.logger.info({ jobId, opHash }, 'user transaction completed');
  }

  private failTask(
    kind: 'inject_payment' | 'inject_user_tx',
    taskId: string,
    jobId: string,
    msg: string,
    cause?: string,
  ): void {
    const status = kind === 'inject_user_tx' ? 'user_tx_failed' : 'payment_failed';
    this.reconcileTries.delete(taskId);
    this.d.store.setWorkState(taskId, 'failed');
    this.d.store.setJobStatus(jobId, status, { errorMessage: msg });
    this.d.metrics.jobs.inc({ status });
    this.d.logger.warn({ jobId, taskId, msg, cause }, `${kind} failed`);
  }

  private userTxStates(worker: Worker, tx: ContractParams | ContractParams[], head: Head) {
    return transactionStates(worker.client, this.d.config.factoryContract, tx, head);
  }

  /**
   * The user's transaction has used up its retries. Decide from the chain, never by
   * guessing. `since` is when its first error happened. Returns false if it might still go
   * through, and throws if the chain can't be checked.
   *
   * After a failure, the user may send the money again, so only report one if nobody can
   * be paid twice:
   *  - If it was never sent, only the user and this relay have its bytes. It's enough
   *    that it can't go through as a whole, and that no part of it already has.
   *  - If it may have been sent, its bytes may be public, and anyone can still send any
   *    part whose notes are unspent. Every part must be dead.
   */
  private async settleUserTx(
    taskId: string,
    jobId: string,
    worker: Worker,
    err: unknown,
    since: number,
  ): Promise<boolean> {
    const cause = err instanceof Error ? err.message : String(err);
    const fail = (reason: string): true => {
      this.failTask('inject_user_tx', taskId, jobId, reason, cause);
      return true;
    };
    const work = this.d.store.getWork(taskId);
    if (!work || work.pinnedCounter == null) return fail(RELAY_PROBLEM); // no try got as far as sending

    const neverSent = work.broadcastState === 'none';
    const tx = JSON.parse(work.payloadJson) as ContractParams | ContractParams[];
    const head = await readHead(worker.client);
    const states = await this.userTxStates(worker, tx, head);
    if (states.every((state) => state === 'applied')) {
      this.completeUserTx(taskId, jobId, work.opHash ?? 'recovered-on-restart');
      return true;
    }
    const isDead = neverSent
      ? states.includes('dead') && !states.includes('applied')
      : states.every((state) => state === 'dead');
    if (isDead) {
      return fail("One of this transaction's notes has already been spent, so it can't go through.");
    }
    // Was it rejected because of the transaction itself? A node that's behind can reject a
    // good one, and requests may reach different nodes. So check on one block that has
    // everything it could have been built on: one from after it was submitted.
    if (
      neverSent &&
      !states.includes('applied') &&
      isTransactionRejected(err) &&
      head.time > since &&
      (await isRejectedAt(worker.client, this.d.config.factoryContract, tx, head))
    ) {
      return fail(
        err instanceof TransactionTooLargeError
          ? cause
          : `The contract rejected this transaction, so it was never sent (${cause}).`,
      );
    }
    return false;
  }

  /**
   * Handle an UNKNOWN thrown error from a payment/inject task. A payment that was never
   * sent → terminal fail (nothing was paid). Anything that may have been sent → never
   * terminal-fail on a guess (the op may have landed): re-enqueue to look for it on chain,
   * bounded, then park (leave non-terminal + recoverable). A user's transaction is retried
   * even if it was never sent, because its fee is already paid. After its last try,
   * settleUserTx decides.
   * This is the relay mirror of the Shield Bridge serverless injector's fund-safety fix.
   */
  private async onTaskError(
    kind: 'inject_payment' | 'inject_user_tx',
    taskId: string,
    jobId: string,
    poolIndex: number,
    err: unknown,
  ): Promise<void> {
    const msg = err instanceof Error ? err.message : 'task failed';
    const broadcastState = this.d.store.getWork(taskId)?.broadcastState ?? 'none';
    const { count: tries, since } = this.reconcileTries.get(taskId) ?? { count: 0, since: Date.now() };
    let action: TaskErrorAction;
    if (kind === 'inject_payment') {
      action = classifyTaskError(broadcastState, tries, MAX_POST_BROADCAST_RECONCILE_TRIES);
    } else if (tries < MAX_POST_BROADCAST_RECONCILE_TRIES) {
      action = 'reconcile';
    } else {
      try {
        if (await this.settleUserTx(taskId, jobId, this.d.workers[poolIndex]!, err, since)) return;
        action = 'park';
      } catch (e) {
        this.d.logger.warn({ jobId, taskId, err: String(e) }, 'could not check the user transaction on chain');
        const maxTries = MAX_POST_BROADCAST_RECONCILE_TRIES + EXTRA_SETTLE_TRIES;
        action = tries < maxTries ? 'reconcile' : 'park';
      }
    }

    if (action === 'fail') return this.failTask(kind, taskId, jobId, RELAY_PROBLEM, msg);

    if (action === 'reconcile') {
      // Re-run the task, which looks for it on chain first if it may have been sent. Leave
      // the work NON-TERMINAL; never write *_failed here.
      this.reconcileTries.set(taskId, { count: tries + 1, since });
      this.d.logger.warn(
        { jobId, taskId, tries, broadcastState, msg },
        `${kind} error — re-queueing to check and retry (not failing)`,
      );
      const t = setTimeout(() => this.dispatch(poolIndex, taskId), RECONCILE_RETRY_DELAY_MS);
      (t as { unref?: () => void }).unref?.();
      return;
    }

    // 'park': the retries are used up, and it might still go through. Leave the work
    // non-terminal + the job in-progress so the next restart's rehydrate finishes it.
    // NEVER *_failed — it may have landed; a false failure would strand the fee / report a
    // phantom failure to the client.
    this.reconcileTries.delete(taskId);
    this.d.logger.error(
      { jobId, taskId, broadcastState, msg },
      `${kind} retries exhausted — left recoverable (NOT marked failed)`,
    );
  }

  private async runInject(taskId: string): Promise<void> {
    const work = this.d.store.getWork(taskId);
    if (!work) return;
    const job = this.d.store.getJob(work.jobId);
    if (!job) return;
    const worker = this.d.workers[work.poolIndex]!;
    const maybeSent = work.broadcastState !== 'none'; // by an earlier try

    try {
      this.d.store.setWorkState(taskId, 'running');

      const userTransaction = JSON.parse(work.payloadJson) as ContractParams | ContractParams[];

      // If an earlier try may have sent it, first check whether it went through. If it
      // didn't, sending the same transaction again is safe: the chain won't let its notes
      // be spent twice.
      if (maybeSent) {
        const states = await this.userTxStates(worker, userTransaction, await readHead(worker.client));
        if (states.every((state) => state === 'applied')) {
          return this.completeUserTx(taskId, job.jobId, work.opHash ?? 'recovered-on-restart');
        }
      }
      if (work.failedSends >= MAX_FAILED_SENDS) {
        throw new Error(`It has failed on chain ${work.failedSends} times, so it won't be sent again.`);
      }

      const stopTimer = this.d.metrics.broadcast.startTimer({ kind: 'user_tx' });
      const counter = await readCounter(worker.client, worker.tezosAddress);
      this.d.store.setBroadcasting(taskId, counter); // pin BEFORE send
      const sent = await injectUserTransaction(
        worker.client,
        this.d.config.factoryContract,
        userTransaction,
        this.d.config.CONFIRMATIONS_PHASE2,
        (h) => this.d.store.setBroadcast(taskId, h),
      );
      stopTimer();

      // It was included, but an included operation can still fail. Usually we try again,
      // but if someone copied the transaction and theirs landed first, it has gone through.
      if (!sent.applied) {
        this.d.store.addFailedSend(taskId);
        const states = await this.userTxStates(worker, userTransaction, await readHead(worker.client));
        if (!states.every((state) => state === 'applied')) {
          throw new Error(`Operation ${sent.hash} was included but failed on chain.`);
        }
      }
      this.completeUserTx(taskId, job.jobId, sent.hash);
    } catch (e) {
      // If the transaction was rejected, this try sent nothing. Record that, unless an
      // earlier try may have sent it.
      if (!maybeSent && isTransactionRejected(e)) this.d.store.clearBroadcasting(taskId);
      // Otherwise it may have landed — never report a false user_tx_failed.
      await this.onTaskError('inject_user_tx', taskId, job.jobId, work.poolIndex, e);
    }
  }

  // ── helpers ───────────────────────────────────────────────────────────────
  private requireJob(jobId: string) {
    if (!jobId || typeof jobId !== 'string') throw new HttpError(400, 'Missing jobId.');
    const job = this.d.store.getJob(jobId);
    if (!job) throw new HttpError(404, `Job not found: ${jobId}`);
    return job;
  }

  private assertSecret(provided: string | undefined, expectedHash: string): void {
    const check = checkJobSecret(provided, expectedHash, this.d.config.REQUIRE_JOB_SECRET);
    if (check === 'missing') throw new HttpError(401, 'Missing job secret.');
    if (check === 'mismatch') throw new HttpError(403, 'Invalid job secret.');
  }

  private validateTxns(txns: unknown, maxTxns: number): void {
    if (!Array.isArray(txns) || txns.length === 0) {
      throw new HttpError(400, 'Transaction must include a non-empty txns array.');
    }
    if (txns.length > maxTxns) {
      throw new HttpError(400, `Too many sapling txns in one operation (${txns.length} > ${maxTxns}).`);
    }
    for (const t of txns) {
      if (typeof t !== 'string' || t.length === 0 || t.length > MAX_TXN_HEX || !HEX.test(t)) {
        throw new HttpError(400, 'Invalid sapling transaction: must be a hex string.');
      }
    }
  }
}
