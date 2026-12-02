import type { TezosToolkit, ContractMethodObject, ContractProvider } from '@tezos-x/octez.js';
import { hasError } from './errors.js';

/**
 * Tezos protocol per-operation gas cap. A limit above it is rejected by the node with
 * `gas_limit_too_high`, so we estimate explicitly and clamp the limit we declare to it.
 */
const HARD_GAS_LIMIT_PER_OP = 1_040_000;

/**
 * Extra room on top of octez.js's estimate, which adds only 100 gas and 20 bytes. What a
 * call really needs depends on the set's Merkle tree, so another call that lands first can
 * raise it. If it goes over the limit, the operation fails on chain. In all 1,277 calls on
 * mainnet and shadownet up to December 2026, calls of the same shape differed by up to
 * 4,700 gas, and storage rose by up to 1,024 bytes from one to the next. Unused storage is
 * free. Extra gas costs 0.1 mutez per unit.
 */
const EXTRA_GAS = 5_000;
const EXTRA_STORAGE = 1_100;
const EXTRA_FEE_MUTEZ = EXTRA_GAS / 10;

/** A transaction that needs more gas than one operation can ever have, so it can never be sent. */
export class TransactionTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransactionTooLargeError';
  }
}

/**
 * Send a Set-contract `default` call (a sapling op) with room to spare in its limits, up
 * to the protocol's gas cap. If it can't run even with the most gas an operation can have
 * (a sapling tx with too many input notes), no limit can make it fit, so we throw a
 * clear, actionable error instead of the cryptic node rejection.
 */
export async function sendSaplingOpCapped(
  client: TezosToolkit,
  method: ContractMethodObject<ContractProvider>,
  label: string,
) {
  const est = await client.estimate.contractCall(method).catch((e: unknown) => {
    // This dry run has the most gas an operation can have.
    if (hasError((e as { errors?: unknown } | null | undefined)?.errors, '.gas_exhausted.operation')) {
      throw new TransactionTooLargeError(
        `This sapling operation needs more gas than the ${HARD_GAS_LIMIT_PER_OP} per-operation cap — the transaction is too large to inject (likely too many input notes; the shielded balance may need consolidating).`,
      );
    }
    throw e;
  });
  const gasLimit = Math.min(Number(est.gasLimit) + EXTRA_GAS, HARD_GAS_LIMIT_PER_OP);
  console.log(
    `[relay-broadcast ${label}] octez-limit=${est.gasLimit} gas · sending ${gasLimit} (cap ${HARD_GAS_LIMIT_PER_OP}) · storage=${est.storageLimit}+${EXTRA_STORAGE} · fee=${est.suggestedFeeMutez}+${EXTRA_FEE_MUTEZ}mutez`,
  );
  return method.send({
    gasLimit,
    storageLimit: Number(est.storageLimit) + EXTRA_STORAGE,
    fee: Number(est.suggestedFeeMutez) + EXTRA_FEE_MUTEZ,
  });
}
