import type { TezosToolkit } from '@tezos-x/octez.js';
import type { ContractParams } from './types.js';
import { TransactionTooLargeError } from './broadcast.js';
import { resolveSetAddress } from './setAddress.js';

/**
 * What happened to a transaction, decided from the chain.
 *
 * The worker's counter can't answer this by itself. Every job on a worker uses the same
 * counter, and another job can run between two tries of this one, so "the counter moved"
 * doesn't mean "our operation landed". These checks look for the transaction itself.
 *
 * Each look-up reads the chain at one block and returns its level and the worker's counter
 * there. If the transaction isn't found, pin THAT counter for the next try, not a newer
 * one. An earlier try can still be included after that block, and the next look-up has to
 * cover it.
 */

type Transaction = ContractParams | ContractParams[];

const toGroups = (tx: Transaction): ContractParams[] => (Array.isArray(tx) ? tx : [tx]);

// ── Reading a Sapling transaction ────────────────────────────────────────────

/** One spend: cv, nullifier and rk (32 bytes each), proof (192), signature (64). */
const SPEND_BYTES = 352;
/** The start of one output: commitment (32 bytes), proof (192), cv (32), epk (32). */
const OUTPUT_START_BYTES = 288;
/** The end of one output, after its payload: nonce (24 bytes), outgoing payload (80), nonce (24). */
const OUTPUT_END_BYTES = 128;

/** What a set records when a Sapling transaction applies. */
export interface SaplingRecords {
  /** One for each note it spends. A set accepts each nullifier only once. */
  nullifiers: string[];
  /** One for each output it creates. */
  commitments: string[];
}

/**
 * Read a hex Sapling transaction. Returns undefined if it can't be read as one.
 * Layout: size of the spends (4 bytes), spends, size of the outputs (4 bytes), outputs, ...
 */
export function readSaplingTx(txHex: string): SaplingRecords | undefined {
  const tx = Buffer.from(txHex, 'hex');
  if (tx.length * 2 !== txHex.length) return undefined; // not hex
  const hash = (at: number): string => tx.subarray(at, at + 32).toString('hex');
  const nullifiers: string[] = [];
  const commitments: string[] = [];
  try {
    let at = 4;
    const spendsEnd = at + tx.readUInt32BE(0);
    const outputsEnd = spendsEnd + 4 + tx.readUInt32BE(spendsEnd); // throws if that's past the end
    if (outputsEnd > tx.length) return undefined;

    for (; at < spendsEnd; at += SPEND_BYTES) nullifiers.push(hash(at + 32));
    if (at !== spendsEnd) return undefined;

    for (at += 4; at < outputsEnd; ) {
      commitments.push(hash(at));
      at += OUTPUT_START_BYTES;
      at += 4 + tx.readUInt32BE(at) + OUTPUT_END_BYTES;
    }
    return at === outputsEnd ? { nullifiers, commitments } : undefined;
  } catch {
    return undefined;
  }
}

// ── Reading the chain ────────────────────────────────────────────────────────

interface BlockOp {
  hash?: string;
  contents?: {
    source?: string;
    counter?: string;
    parameters?: { value?: unknown };
    metadata?: { operation_result?: { status?: string } };
  }[];
}

/** A block's manager operations (validation pass 3). */
async function managerOps(client: TezosToolkit, level: number): Promise<BlockOp[]> {
  const block = (await client.rpc.getBlock({ block: String(level) })) as { operations?: BlockOp[][] };
  return block.operations?.[3] ?? [];
}

/** Did every part of it apply? Undefined if the block doesn't include the results. */
function opApplied(op: BlockOp | undefined): boolean | undefined {
  const results = op?.contents?.map((c) => c.metadata?.operation_result?.status);
  if (!results?.length) return undefined;
  if (results.some((status) => status !== undefined && status !== 'applied')) return false;
  return results.every((status) => status === 'applied') || undefined;
}

/** The block a look-up reads the chain at, and the worker's counter there. */
interface Head {
  level: number;
  counter: number;
}

/**
 * Pick the newest block to check. If its counter is lower than the pinned one, the node is
 * behind where it was (or we're on a different one that's behind), so it can't tell what
 * happened after the pin. That's an error, not "nothing happened".
 */
async function readHead(client: TezosToolkit, workerTz1: string, pinnedCounter: number | null): Promise<Head> {
  const { level } = await client.rpc.getBlockHeader();
  const counter = Number((await client.rpc.getContract(workerTz1, { block: String(level) })).counter);
  if (!(counter >= (pinnedCounter ?? 0))) {
    throw new Error(`The node is behind: the worker's counter is ${counter} there, but was already ${pinnedCounter}.`);
  }
  return { level, counter };
}

// ── Finding the worker's own operation ───────────────────────────────────────

/** An operation the worker sent, as its block recorded it. */
export interface SentOperation {
  hash: string;
  level: number;
  applied: boolean;
}

/**
 * How many of the worker's operations after the pin to check. We sign moments after
 * pinning, so almost nothing can come before ours: one that was already on its way, or a
 * `relay registry` command (which uses worker 0's key).
 */
const MAX_OPS_AFTER_PIN = 10;

/**
 * Go through the worker's operations after `pinnedCounter`, in order, looking for one that
 * carries exactly this transaction. If several do, prefer one that applied.
 *
 * Finding each operation's block takes a binary search over the counter's history: a few
 * small requests, even after a long downtime. If the node can't show one of the
 * operations, this throws instead of skipping it, because that one could be ours.
 */
async function searchOperations(
  client: TezosToolkit,
  workerTz1: string,
  pinnedCounter: number,
  head: Head,
  groups: ContractParams[],
): Promise<SentOperation | undefined> {
  const known = new Map([[head.level, head.counter]]);
  const counterAt = async (level: number): Promise<number> => {
    let counter = known.get(level);
    if (counter === undefined) {
      try {
        counter = Number((await client.rpc.getContract(workerTz1, { block: String(level) })).counter ?? 0);
      } catch (e) {
        // Nodes answer 404 for old blocks they've dropped. Those are normally from before
        // the pin. If one isn't, the check for a missing operation below catches it.
        if ((e as { status?: number }).status !== 404) throw e;
        counter = 0;
      }
      known.set(level, counter);
    }
    return counter;
  };

  // Step back, further each time, to a block from before the pin.
  for (let level = head.level, step = 8; level > 1 && (await counterAt(level)) > pinnedCounter; step *= 2) {
    level = Math.max(level - step, 1);
  }

  // Compare whole transactions, not parts: someone could hide one inside another's data.
  const ours = JSON.stringify(groups.map((g) => g.txns.map((txn) => ({ bytes: txn.toLowerCase() }))));
  let found: SentOperation | undefined;
  let counter = pinnedCounter;

  for (let i = 0; i < MAX_OPS_AFTER_PIN && counter < head.counter; i++) {
    // The next operation is in the first block where the counter is past `counter`.
    const levels = [...known];
    let before = Math.max(0, ...levels.filter(([, c]) => c <= counter).map(([level]) => level));
    let after = Math.min(...levels.filter(([level, c]) => c > counter && level > before).map(([level]) => level));
    while (after - before > 1) {
      const middle = Math.floor((before + after) / 2);
      if ((await counterAt(middle)) > counter) after = middle;
      else before = middle;
    }

    const next = String(counter + 1);
    const op = (await managerOps(client, after)).find(
      (o) => o.contents?.[0]?.source === workerTz1 && o.contents[0].counter === next,
    );
    const lastCounter = Number(op?.contents?.[op.contents.length - 1]?.counter);
    if (!op?.hash || !op.contents || !(lastCounter > counter)) {
      throw new Error(`The node can't show the worker's operation with counter ${next}.`);
    }
    const sent = JSON.stringify(op.contents.flatMap((c) => (c.parameters ? [c.parameters.value] : [])));
    if (sent === ours) {
      const applied = opApplied(op);
      if (applied === undefined) throw new Error(`The node can't show the result of operation ${op.hash}.`);
      found = { hash: op.hash, level: after, applied };
      if (applied) return found;
    }
    counter = lastCounter;
  }
  return found;
}

/**
 * Find the operation in which the worker sent exactly this transaction, if it's on chain.
 * `pinnedCounter` is the worker's counter from before the try that may have sent it.
 * Throws if the node can't answer: treat that as unknown, never as a yes or a no.
 *
 * Payments must use this, not {@link transactionState}. See there for why.
 */
export async function findSentOperation(
  client: TezosToolkit,
  workerTz1: string,
  pinnedCounter: number,
  tx: Transaction,
): Promise<{ operation: SentOperation | undefined; level: number; counter: number }> {
  const head = await readHead(client, workerTz1, pinnedCounter);
  const operation = await searchOperations(client, workerTz1, pinnedCounter, head, toGroups(tx));
  return { operation, ...head };
}

// ── The state of a user's transaction ────────────────────────────────────────

/**
 *  - 'applied': it went through.
 *  - 'dead': something else spent one of its notes, so it can never go through.
 *  - 'open': neither, so it could still go through.
 */
export type TransactionState = 'applied' | 'dead' | 'open';

/**
 * What the chain says about a user's transaction or batch. If all of its notes are spent
 * and all of its outputs exist, it applied, whichever operation carried it. One with no
 * outputs (an unshield that uses its notes exactly) leaves only spent notes, which another
 * transaction could have spent. For that, we look for our own operation instead.
 *
 * `pinnedCounter` is the worker's counter from before the try that may have sent it, or
 * null if it was never sent. Throws if the node can't answer: treat that as unknown.
 *
 * NEVER use this to accept a payment. Whoever builds a transaction chooses its outputs, and
 * could reuse ones that already exist, then spend its notes some other way. That would
 * make it look applied. With their own transaction, that only fools them. With a payment,
 * they'd get a free job.
 */
export async function transactionState(
  client: TezosToolkit,
  factoryAddress: string,
  workerTz1: string,
  pinnedCounter: number | null,
  tx: Transaction,
): Promise<{ state: TransactionState; counter: number }> {
  const groups = toGroups(tx);
  const head = await readHead(client, workerTz1, pinnedCounter);
  const result = (state: TransactionState) => ({ state, counter: head.counter });
  const weSentIt = async (): Promise<boolean> =>
    pinnedCounter != null &&
    (await searchOperations(client, workerTz1, pinnedCounter, head, groups))?.applied === true;

  const readSet = async (set: string) => {
    const diff = await client.rpc.getSaplingDiffByContract(set, { block: String(head.level) });
    return {
      nullifiers: new Set(diff.nullifiers),
      commitments: new Set(diff.commitments_and_ciphertexts.map(([commitment]) => commitment)),
    };
  };
  const sets = new Map<string, Awaited<ReturnType<typeof readSet>>>();

  let notes = 0;
  let spent = 0;
  let outputs = 0;
  let created = 0;
  for (const group of groups) {
    const records = group.txns.map(readSaplingTx);
    if (!records.every((r) => r !== undefined)) return result((await weSentIt()) ? 'applied' : 'open');

    const set = await resolveSetAddress(client, factoryAddress, group.contract, group.token_id);
    const { nullifiers, commitments } = sets.get(set) ?? (await readSet(set));
    sets.set(set, { nullifiers, commitments });
    for (const record of records) {
      notes += record.nullifiers.length;
      spent += record.nullifiers.filter((n) => nullifiers.has(n)).length;
      outputs += record.commitments.length;
      created += record.commitments.filter((c) => commitments.has(c)).length;
    }
  }

  if (outputs > 0 && created === outputs && spent === notes) return result('applied');
  if (spent === 0) return result('open');
  if (outputs === 0 && spent === notes && (await weSentIt())) return result('applied');
  return result('dead');
}

/**
 * What the block that included an operation says about it: applied (true) or not (false).
 * `confirmation()` also resolves for operations that were included but FAILED, so it can't
 * tell. Undefined if that block doesn't have the operation (for example, after a reorg) or
 * its result.
 */
export async function includedOperationApplied(
  client: TezosToolkit,
  opHash: string,
  level: number,
): Promise<boolean | undefined> {
  return opApplied((await managerOps(client, level)).find((op) => op.hash === opHash));
}

// ── Errors ───────────────────────────────────────────────────────────────────

/**
 * Did the transaction itself cause this error? Yes if the contract rejected it, or it's too
 * large to ever fit. Both come from the dry runs octez.js does before it sends anything, so
 * that try sent nothing. Anything else (an unreachable node, a worker that's out of gas
 * money, a counter mismatch) is about the relay, and may have come after sending.
 */
export function isTransactionRejected(error: unknown): boolean {
  if (error instanceof TransactionTooLargeError) return true;
  const errors = (error as { errors?: unknown } | null | undefined)?.errors;
  return (
    Array.isArray(errors) &&
    errors.some((e: { id?: unknown } | null) => typeof e?.id === 'string' && e.id.endsWith('.michelson_v1.script_rejected'))
  );
}

/**
 * Does the relay's own node have a block from after `time` (in ms)? Once it has one from
 * after a transaction was submitted, it has every block the transaction could have been
 * built on. Until then, it can reject a transaction that's fine.
 */
export async function nodeHasBlockAfter(client: TezosToolkit, time: number): Promise<boolean> {
  const { timestamp } = await client.rpc.getBlockHeader();
  return Date.parse(timestamp) > time;
}
