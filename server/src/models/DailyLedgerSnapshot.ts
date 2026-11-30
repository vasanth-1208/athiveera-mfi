import mongoose, { Schema, Document } from 'mongoose';
import { createTenantModel } from '../config/tenantContext';

export interface IDailyLedgerSnapshot extends Document {
  branchId: mongoose.Types.ObjectId;
  dateKey: string; // YYYY-MM-DD (IST)
  openingBalance: number;
  totalCredits: number;
  totalDebits: number;
  closingBalance: number;
  createdAt: Date;
  updatedAt: Date;
}

const DailyLedgerSnapshotSchema: Schema = new Schema(
  {
    branchId: { type: Schema.Types.ObjectId, ref: 'Branch', required: true },
    dateKey: { type: String, required: true, trim: true },
    openingBalance: { type: Number, required: true },
    totalCredits: { type: Number, required: true },
    totalDebits: { type: Number, required: true },
    closingBalance: { type: Number, required: true }
  },
  { timestamps: true }
);

DailyLedgerSnapshotSchema.index({ branchId: 1, dateKey: 1 }, { unique: true });

export const DailyLedgerSnapshot = createTenantModel(
  'DailyLedgerSnapshot',
  mongoose.model<IDailyLedgerSnapshot>('DailyLedgerSnapshot', DailyLedgerSnapshotSchema)
);
