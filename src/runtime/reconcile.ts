import type { TezosToolkit } from '@tezos-x/octez.js';
import type { BroadcastState } from '../store/index.js';

/** What to do with a task that threw, given whether a broadcast was in flight. */
export type TaskErrorAction = 'fail' | 'reconcile' | 'park';

/**
 * Decide how to handle an error thrown by a payment/inject task.
 *
 * The load-bearing rule (mirrors the Shield Bridge serverless injector): NEVER write a
 * terminal `*_failed` for a job whose broadcast may have landed. A pre-broadcast error
 * (`broadcastState === 'none'`) is a genuine failure — nothing was sent. But once a
 * broadcast is in flight, an unknown/transient error (e.g. an RPC blip during the
 * post-broadcast applied-check) does NOT mean the op failed — it may have landed and
 * paid the worker / moved the user's funds. Flipping such a job to `*_failed` would
 * strand the fee and report a false failure to the client. So:
 *   - 'none'                    → 'fail'      (terminal, nothing was broadcast)
 *   - broadcast in flight, tries < max → 'reconcile' (re-run to resolve from chain state)
 *   - broadcast in flight, exhausted   → 'park'      (leave non-terminal + recoverable)
 *
 * Note: a KNOWN on-chain failure (the explicit applied-check saying "did not apply") is
 * handled directly by the caller, not here — this governs only UNKNOWN thrown errors. And
 * it's only for payments: a user's transaction has its fee already paid, so the processor
 * also retries it if it was never sent, then decides from the chain (settleUserTx).
 */
export function classifyTaskError(
  broadcastState: BroadcastState,
  tries: number,
  maxTries: number,
): TaskErrorAction {
  if (broadcastState === 'none') return 'fail';
  return tries < maxTries ? 'reconcile' : 'park';
}

/**
 * Read a tz1 account's current counter. We record ("pin") it just before `.send()`, which
 * marks that this try may have sent the operation.
 *
 * The counter alone never shows that OUR operation landed. Every job on this worker uses
 * the same counter, and another job can run between two tries of this one. outcome.ts
 * looks for the transaction itself.
 */
export async function readCounter(client: TezosToolkit, address: string): Promise<number> {
  const contract = await client.rpc.getContract(address);
  return Number(contract.counter ?? 0);
}
