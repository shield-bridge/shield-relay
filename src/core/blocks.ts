import type { TezosToolkit } from '@tezos-x/octez.js';
import type { SimContent } from './payment.js';

/** What a block records about one part of an operation. */
export interface BlockContent extends SimContent {
  destination?: string;
  parameters?: { value?: unknown };
}

interface BlockOp {
  hash?: string;
  contents?: BlockContent[];
}

/** A block's manager operations (validation pass 3). `block` is its hash or level. */
export async function managerOps(client: TezosToolkit, block: string | number): Promise<BlockOp[]> {
  const { operations } = (await client.rpc.getBlock({ block: String(block) })) as { operations?: BlockOp[][] };
  return operations?.[3] ?? [];
}

/** One block to check everything at, so the answers don't come from different blocks. */
export interface Head {
  hash: string;
  level: number;
  /** When it was made, in ms. */
  time: number;
}

/** The node's newest block. Throws if it's older than `minLevel`, which we've already seen. */
export async function readHead(client: TezosToolkit, minLevel = 0): Promise<Head> {
  const { hash, level, timestamp } = await client.rpc.getBlockHeader();
  if (level < minLevel) {
    throw new Error(`The node is behind: its newest block is ${level}, but we've already seen ${minLevel}.`);
  }
  return { hash, level, time: Date.parse(timestamp) };
}

/** How often to look for new blocks, and when to give up (octez.js's default). */
const POLL_MS = 2_000;
const GIVE_UP_MS = 180_000;

/** An operation in a block. Being included isn't enough: it can be included and still fail. */
export interface IncludedOperation {
  hash: string;
  level: number;
  contents: BlockContent[];
  applied: boolean;
}

/**
 * Wait for a block to include an operation, with `confirmations` blocks in total (counting
 * that one). Returns what the block says, including whether the operation applied.
 *
 * This is used instead of octez.js's `confirmation()`. There, one failed request ends the
 * wait, and every later wait on the same client then times out without checking anything.
 * It also doesn't say whether the operation applied. This one keeps going after errors.
 */
export async function waitForOperation(
  client: TezosToolkit,
  hash: string,
  confirmations: number,
): Promise<IncludedOperation> {
  /** Look for it in one block. Throws if the block has it but doesn't show its result. */
  const lookIn = async (level: number): Promise<IncludedOperation | undefined> => {
    const contents = (await managerOps(client, level)).find((op) => op.hash === hash)?.contents;
    if (!contents) return undefined;
    const results = contents.map((c) => c.metadata?.operation_result?.status);
    if (results.length === 0 || results.includes(undefined)) {
      throw new Error(`Block ${level} doesn't show the result of operation ${hash}.`);
    }
    return { hash, level, contents, applied: results.every((status) => status === 'applied') };
  };

  const deadline = Date.now() + GIVE_UP_MS;
  let next: number | undefined;
  let found: IncludedOperation | undefined;
  let cause: unknown;
  for (;;) {
    try {
      const head = (await client.rpc.getBlockHeader()).level;
      next ??= Math.max(head - 2, 1); // it may already be in a block made since we sent it
      while (!found && next <= head) {
        found = await lookIn(next);
        if (!found) next++;
      }
      if (found && head >= found.level + confirmations - 1) {
        // While we waited for more blocks, a reorg may have replaced that one. Read it again.
        if (confirmations > 1) found = await lookIn(found.level);
        if (found) return found;
      }
    } catch (e) {
      cause = e;
    }
    if (Date.now() >= deadline) {
      throw new Error(`Operation ${hash} wasn't confirmed within ${GIVE_UP_MS / 60_000} minutes.`, { cause });
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}
