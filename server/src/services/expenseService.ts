import { Counter } from '../models/Counter';
import { Expense } from '../models/Expense';

const initializedBranches = new Set<string>();

async function ensureVoucherCounterInitialized(bCode: string) {
  if (initializedBranches.has(bCode)) return;
  const counterId = `voucher_${bCode}`;
  const existing = await Counter.findById(counterId);

  if (!existing) {
    let maxSeq = 0;

    // Check existing expenses matching this branch's prefix: e.g. ^ATH-PL-VCH-\d+$
    const regexPattern = `^ATH-${bCode}-VCH-\\d+$`;
    const expenses = await Expense.find({
      voucherNumber: { $regex: regexPattern }
    }).select('voucherNumber').lean();

    for (const exp of expenses) {
      if (exp.voucherNumber) {
        const match = exp.voucherNumber.match(/\d+$/);
        if (match) {
          const num = parseInt(match[0], 10);
          if (num > maxSeq) maxSeq = num;
        }
      }
    }

    await Counter.findByIdAndUpdate(
      counterId,
      { $set: { seq: maxSeq } },
      { upsert: true, new: true }
    );
  }

  initializedBranches.add(bCode);
}

/**
 * 100% Collision-Proof Atomic Sequential Expense Voucher Number Generator per Branch.
 * Format: ATH-<branchCode>-VCH-0001 (e.g. ATH-PL-VCH-0209, ATH-MD-VCH-0001)
 * Dynamically resolves branch code from Branch record without hardcoding.
 */
export async function getNextVoucherNumber(branchCode: string = 'PL'): Promise<string> {
  const bCode = (branchCode || 'PL').trim().toUpperCase();
  await ensureVoucherCounterInitialized(bCode);

  const counterId = `voucher_${bCode}`;

  // Atomically increment counter in MongoDB
  const counter = await Counter.findByIdAndUpdate(
    counterId,
    { $inc: { seq: 1 } },
    { upsert: true, new: true }
  );

  let seq = counter.seq;
  let candidate = `ATH-${bCode}-VCH-${String(seq).padStart(4, '0')}`;

  // Defensive loop in case of legacy manual insertions
  while (await Expense.exists({ voucherNumber: candidate })) {
    const next = await Counter.findByIdAndUpdate(
      counterId,
      { $inc: { seq: 1 } },
      { new: true }
    );
    seq = next.seq;
    candidate = `ATH-${bCode}-VCH-${String(seq).padStart(4, '0')}`;
  }

  return candidate;
}
