import { OpKind, type TezosToolkit } from '@tezos-x/octez.js';
import { managerOps, type BlockContent, type Head } from './blocks.js';
import { TransactionTooLargeError } from './broadcast.js';
import { hasError } from './errors.js';
import { sumAppliedTransfersTo } from './payment.js';
import { readSaplingTx, type SaplingRecords } from './saplingTx.js';
import { resolveSetAddress } from './setAddress.js';
import type { ContractParams } from './types.js';

/**
 * What happened to a Sapling transaction, decided from what spent its notes.
 *
 * Nothing else can tell us:
 *  - The worker's counter is shared by every job on that worker, so it may have moved for
 *    another job.
 *  - Our own operation isn't the only one that can carry the transaction. Once we send
 *    it, its bytes are public, and anyone can copy them into their own operation. If
 *    theirs lands first, ours fails, but the transaction has gone through.
 *
 * Every function checks the chain at the block it's given, and throws if the node can't
 * answer. Treat that as unknown, never as a yes or a no.
 */
export type TransactionState =
  /** None of its notes are spent: it hasn't gone through, but it still could. */
  | 'open'
  /** It went through, whoever sent it. */
  | 'applied'
  /** A different transaction spent one of its notes, so it can never go through. */
  | 'dead';

type Transaction = ContractParams | ContractParams[];

const toGroups = (tx: Transaction): ContractParams[] => (Array.isArray(tx) ? tx : [tx]);

// ── Reading a set ────────────────────────────────────────────────────────────

const READ_TIMEOUT_MS = 30_000;
/** More records than any set has. Skipping this many leaves them all out. */
const ALL = 1_000_000_000;

/**
 * Read what a set had recorded by a block, oldest first. Records are only ever added at
 * the end, so skipping the ones we don't need turns about a megabyte into a few hundred
 * bytes. octez.js can't skip any. Its timeout also doesn't cover a response that stalls.
 */
async function readSet(
  client: TezosToolkit,
  set: string,
  block: string | number,
  skip: { nullifiers: number; commitments: number },
): Promise<SaplingRecords> {
  const node = client.rpc.getRpcUrl().replace(/\/+$/, '');
  const response = await fetch(
    `${node}/chains/main/blocks/${block}/context/contracts/${set}/single_sapling_get_diff` +
      `?offset_nullifier=${skip.nullifiers}&offset_commitment=${skip.commitments}`,
    { signal: AbortSignal.timeout(READ_TIMEOUT_MS) },
  );
  if (!response.ok) {
    throw Object.assign(new Error(`Couldn't read a set (HTTP ${response.status}).`), { status: response.status });
  }
  const diff = (await response.json()) as {
    nullifiers: string[];
    commitments_and_ciphertexts: [commitment: string, ciphertext: unknown][];
  };
  return {
    nullifiers: diff.nullifiers,
    commitments: diff.commitments_and_ciphertexts.map(([commitment]) => commitment),
  };
}

// ── Finding what spent a note ────────────────────────────────────────────────

/**
 * The transactions in each call to `set` that was applied, made directly or by a contract.
 * If this part of the operation applied, so did every call it led to.
 */
function appliedCalls(content: BlockContent, set: string): string[][] {
  if (content.metadata?.operation_result?.status !== 'applied') return [];
  return [content, ...(content.metadata.internal_operation_results ?? [])]
    .filter((call) => call.destination === set && Array.isArray(call.parameters?.value))
    .map((call) =>
      (call.parameters!.value as { bytes?: unknown }[]).flatMap((v) =>
        typeof v?.bytes === 'string' ? [v.bytes.toLowerCase()] : [],
      ),
    );
}

/**
 * Find the call that spent a note. `index` is the note's place in the set's list at `head`.
 *
 * This searches the blocks for the one where the note was spent: a few small requests,
 * even a long time later. Then it finds the call in that block. If the node can't show
 * the call (it may have dropped old blocks, or answered from another fork), this throws.
 */
async function findSpend(
  client: TezosToolkit,
  set: string,
  nullifier: string,
  index: number,
  head: Head,
): Promise<{ txns: string[]; content: BlockContent }> {
  const spentBy = async (level: number): Promise<boolean> => {
    try {
      const { nullifiers } = await readSet(client, set, level, { nullifiers: index, commitments: ALL });
      return nullifiers.length > 0;
    } catch (e) {
      // Nodes answer 404 or 410 for old blocks they've dropped. Treat those as from before
      // it was spent. If that's wrong, the call won't be in the block we find below.
      const { status } = e as { status?: number };
      if (status === 404 || status === 410) return false;
      throw e;
    }
  };

  // Step back, further each time, to a block from before it was spent. Then narrow it down.
  let after = head.level; // spent by this block
  let before = head.level - 1;
  for (let step = 1; before > 0 && (await spentBy(before)); step *= 2) {
    after = before;
    before = Math.max(before - step, 0);
  }
  while (after - before > 1) {
    const middle = Math.floor((before + after) / 2);
    if (await spentBy(middle)) after = middle;
    else before = middle;
  }

  for (const { contents = [] } of await managerOps(client, after === head.level ? head.hash : after)) {
    for (const content of contents) {
      const txns = appliedCalls(content, set).find((call) =>
        call.some((txn) => readSaplingTx(txn)?.nullifiers.includes(nullifier)),
      );
      if (txns) return { txns, content };
    }
  }
  throw new Error(`The node can't show what spent a note (looked in block ${after}).`);
}

/** Read what we need to follow a transaction. */
function readTrackedTx(txn: string): SaplingRecords {
  const records = readSaplingTx(txn);
  if (!records?.nullifiers.length) {
    throw new Error("This isn't a Sapling transaction that spends notes, so it can't be followed.");
  }
  return records;
}

/**
 * Find out exactly what happened to a transaction, from the call that spent its first
 * note. `nullifiers` is the set's whole list at `head`.
 */
async function findTransaction(
  client: TezosToolkit,
  set: string,
  nullifiers: string[],
  txn: string,
  head: Head,
): Promise<{ state: 'open' | 'dead' } | { state: 'applied'; content: BlockContent }> {
  const notes = readTrackedTx(txn).nullifiers;
  const indexes = notes.map((note) => nullifiers.indexOf(note));
  if (indexes.every((index) => index < 0)) return { state: 'open' };
  if (indexes.some((index) => index < 0)) return { state: 'dead' };
  const { txns, content } = await findSpend(client, set, notes[0]!, indexes[0]!, head);
  return txns.includes(txn.toLowerCase()) ? { state: 'applied', content } : { state: 'dead' };
}

// ── Payments and user transactions ───────────────────────────────────────────

/**
 * The state of a fee payment, and how much the worker got from the operation that applied
 * it (in mutez). Whoever carried it, these exact bytes pay the worker the same.
 *
 * This compares the whole transaction, and never relies on its outputs. The payer chooses
 * those and could reuse ones that already exist, then spend the note some other way.
 */
export async function paymentState(
  client: TezosToolkit,
  factoryAddress: string,
  payment: ContractParams,
  workerTz1: string,
  head: Head,
): Promise<{ state: TransactionState; receivedMutez: bigint }> {
  const [txn] = payment.txns;
  if (!txn || payment.txns.length > 1) throw new Error('A payment is exactly one transaction.');
  const set = await resolveSetAddress(client, factoryAddress);
  const { nullifiers } = await readSet(client, set, head.hash, { nullifiers: 0, commitments: ALL });
  const found = await findTransaction(client, set, nullifiers, txn, head);
  const receivedMutez = found.state === 'applied' ? sumAppliedTransfersTo([found.content], workerTz1) : 0n;
  return { state: found.state, receivedMutez };
}

/**
 * The state of each Sapling transaction in a user's job, in order. They're checked one by
 * one because someone could copy just part of a batch.
 *
 * If a transaction's notes are all spent and its outputs all exist, it applied. This
 * doesn't need the node to have old blocks. Whoever built it could fake that, but they'd
 * only fool themselves. If it has no outputs (it uses its notes exactly), find the call
 * that spent them.
 */
export async function transactionStates(
  client: TezosToolkit,
  factoryAddress: string,
  tx: Transaction,
  head: Head,
): Promise<TransactionState[]> {
  const spentNotes = new Map<string, string[]>();
  const outputs = new Map<string, Set<string>>();
  const states: TransactionState[] = [];
  for (const group of toGroups(tx)) {
    const set = await resolveSetAddress(client, factoryAddress, group.contract, group.token_id);
    if (!spentNotes.has(set)) {
      spentNotes.set(set, (await readSet(client, set, head.hash, { nullifiers: 0, commitments: ALL })).nullifiers);
    }
    const nullifiers = spentNotes.get(set)!;
    for (const txn of group.txns) {
      const records = readTrackedTx(txn);
      if (records.commitments.length > 0 && records.nullifiers.every((note) => nullifiers.includes(note))) {
        if (!outputs.has(set)) {
          const { commitments } = await readSet(client, set, head.hash, { nullifiers: ALL, commitments: 0 });
          outputs.set(set, new Set(commitments));
        }
        const created = outputs.get(set)!;
        states.push(records.commitments.every((output) => created.has(output)) ? 'applied' : 'dead');
      } else {
        states.push((await findTransaction(client, set, nullifiers, txn, head)).state);
      }
    }
  }
  return states;
}

// ── Rejections ───────────────────────────────────────────────────────────────

const SCRIPT_REJECTED = '.michelson_v1.script_rejected';

/**
 * Did the transaction itself cause this error? Yes if a contract rejected it, or it's too
 * large to ever fit. Both come from the dry runs octez.js does before it sends anything, so
 * that try sent nothing. Anything else (an unreachable node, a worker that's out of gas
 * money, a counter mismatch) is about the relay, and may have come after sending.
 */
export function isTransactionRejected(error: unknown): boolean {
  return (
    error instanceof TransactionTooLargeError ||
    hasError((error as { errors?: unknown } | null | undefined)?.errors, SCRIPT_REJECTED)
  );
}

/**
 * Dry-run a user's transaction on one block. Is it rejected there because of the
 * transaction itself? Other errors (like a worker that's out of gas money) don't count.
 */
export async function isRejectedAt(
  client: TezosToolkit,
  factoryAddress: string,
  tx: Transaction,
  head: Head,
): Promise<boolean> {
  const calls = [];
  for (const { txns, contract, token_id } of toGroups(tx)) {
    const set = await client.contract.at(await resolveSetAddress(client, factoryAddress, contract, token_id));
    calls.push(set.methodsObject.default!(txns));
  }
  const { opOb } =
    calls.length === 1
      ? await client.prepare.contractCall(calls[0]!)
      : await client.prepare.batch(calls.map((c) => ({ kind: OpKind.TRANSACTION, ...c.toTransferParams() })));
  const { contents } = (await client.rpc.simulateOperation(
    { operation: { branch: opOb.branch, contents: opOb.contents }, chain_id: await client.rpc.getChainId() },
    { block: head.hash },
  )) as { contents: BlockContent[] };
  return contents
    .flatMap(({ metadata }) => [
      metadata?.operation_result,
      ...(metadata?.internal_operation_results ?? []).map((call) => call.result),
    ])
    .some(
      (result) =>
        hasError(result?.errors, SCRIPT_REJECTED) ||
        // On its own, the dry run had the most gas any operation can have. In a batch, it's less.
        (calls.length === 1 && hasError(result?.errors, '.gas_exhausted.operation')),
    );
}
