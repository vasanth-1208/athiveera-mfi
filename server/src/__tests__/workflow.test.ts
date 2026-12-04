import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { ENV } from '../config/env';
import { setMadathukulamConnection } from '../config/tenantContext';
import { app } from '../index';
import { Branch } from '../models/Branch';
import { User } from '../models/User';
import { Customer } from '../models/Customer';
import { Group } from '../models/Group';
import { Loan } from '../models/Loan';
import { Installment } from '../models/Installment';
import { Payment } from '../models/Payment';
import { CashTransaction } from '../models/CashTransaction';
import { CollectionDeletionRequest } from '../models/CollectionDeletionRequest';
import { AuditLog } from '../models/AuditLog';

let mongod: MongoMemoryServer;
let plBranchId: string;
let mdBranchId: string;
let mainAdminToken: string;
let managerPlToken: string;
let staffPlToken: string;
let staffMdToken: string;
let staffPlId: string;
let staffMdId: string;

const signToken = (user: any) =>
  jwt.sign(
    {
      id: String(user._id),
      username: user.username,
      name: user.name,
      role: user.role,
      branchId: user.branchId ? String(user.branchId) : null
    },
    ENV.JWT_SECRET,
    { expiresIn: '1h' }
  );

describe('Transfers, Collections Reversal Approval, Logs RBAC, Chat & Notifications', () => {
  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    setMadathukulamConnection(null);

    const plBranch = await Branch.create({ name: 'Pollachi', code: 'PL', cashBalance: 50000, bankBalance: 10000 });
    const mdBranch = await Branch.create({ name: 'Madathukulam', code: 'MD', cashBalance: 40000, bankBalance: 10000 });
    plBranchId = String(plBranch._id);
    mdBranchId = String(mdBranch._id);

    const [mainAdmin, managerPl, staffPl, staffMd] = await Promise.all([
      User.create({ username: 'admin_test', passwordHash: 'hashed_pw', name: 'Main Admin', role: 'MAIN_ADMIN', branchId: null }),
      User.create({ username: 'mgr_pl', passwordHash: 'hashed_pw', name: 'PL Manager', role: 'BRANCH_MANAGER', branchId: plBranch._id }),
      User.create({ username: 'staff_pl', passwordHash: 'hashed_pw', name: 'PL Staff', role: 'COLLECTION_STAFF', branchId: plBranch._id }),
      User.create({ username: 'staff_md', passwordHash: 'hashed_pw', name: 'MD Staff', role: 'COLLECTION_STAFF', branchId: mdBranch._id })
    ]);

    staffPlId = String(staffPl._id);
    staffMdId = String(staffMd._id);
    mainAdminToken = signToken(mainAdmin);
    managerPlToken = signToken(managerPl);
    staffPlToken = signToken(staffPl);
    staffMdToken = signToken(staffMd);
  }, 180000);

  afterAll(async () => {
    await mongoose.disconnect();
    if (mongod) await mongod.stop();
  });

  it('submits collection deletion request, approves via Branch Manager, hard-deletes receipt, creates audit log, and restricts log delete strictly to Admin', async () => {
    const cust = await Customer.create({
      branchId: plBranchId,
      customerId: 'ATH-PL-CUST-9999',
      name: 'Test Borrower',
      phone: '9999999999',
      address: 'Pollachi Road'
    });
    const grp = await Group.create({
      branchId: plBranchId,
      groupCode: 999,
      name: 'TEST GROUP',
      collectionDay: 'THURSDAY',
      staffId: staffPlId,
      staffName: 'PL Staff'
    });
    const loan = await Loan.create({
      branchId: plBranchId,
      loanNumber: 'ATH-PL-LN-9999',
      customerId: cust._id,
      groupId: grp._id,
      principal: 10000,
      interestRate: 15,
      interestAmount: 1500,
      totalPayable: 11500,
      tenureWeeks: 10,
      installmentAmount: 1150,
      outstandingPrincipal: 8850,
      outstandingInterest: 1500,
      outstandingTotal: 10350,
      totalPaid: 1150,
      status: 'ACTIVE',
      assignedStaffId: staffPlId,
      assignedStaffName: 'PL Staff'
    });
    const inst = await Installment.create({
      loanId: loan._id,
      customerId: cust._id,
      groupId: grp._id,
      branchId: plBranchId,
      installmentNumber: 1,
      dueDate: new Date('2026-12-03T00:00:00.000Z'),
      expectedAmount: 1150,
      paidAmount: 1150,
      balanceAmount: 0,
      paidDate: new Date('2026-12-03T10:00:00.000Z'),
      status: 'PAID'
    });
    const payment = await Payment.create({
      receiptNumber: 'RCP-TEST-0001',
      loanId: loan._id,
      customerId: cust._id,
      groupId: grp._id,
      branchId: plBranchId,
      collectorId: staffPlId,
      amount: 1150,
      paymentDate: new Date('2026-12-03T10:00:00.000Z'),
      paymentMethod: 'CASH',
      allocations: [
        {
          installmentId: inst._id,
          amount: 1150,
          principalPortion: 1150,
          interestPortion: 0,
          savingsPortion: 0
        }
      ]
    });
    await CashTransaction.create({
      branchId: plBranchId,
      transactionDate: new Date('2026-12-03T10:00:00.000Z'),
      type: 'CREDIT',
      category: 'LOAN_COLLECTION',
      amount: 1150,
      accountType: 'CASH',
      description: 'Receipt RCP-TEST-0001 collection',
      relatedEntityType: 'COLLECTION',
      relatedEntityId: payment._id,
      runningBalance: 50000,
      createdById: staffPlId
    });

    // 1. Staff requests reversal
    const reqRes = await request(app)
      .post('/api/collections/reversal-requests')
      .set('Authorization', `Bearer ${staffPlToken}`)
      .send({ paymentId: String(payment._id), reason: 'Wrong entry amount' })
      .expect(201);

    const delReqId = reqRes.body.request._id;

    // 2. Branch Manager receives notification
    const mgrNotifRes = await request(app)
      .get('/api/notifications')
      .set('Authorization', `Bearer ${managerPlToken}`)
      .expect(200);
    expect(
      mgrNotifRes.body.notifications.some((n: any) => n.type === 'REVERSAL_REQUESTED' && n.relatedEntityId === String(delReqId))
    ).toBe(true);

    // 3. Collection Staff CANNOT approve (403)
    await request(app)
      .post(`/api/collections/reversal-requests/${delReqId}/approve`)
      .set('Authorization', `Bearer ${staffPlToken}`)
      .expect(403);

    // 4. Branch Manager approves -> Payment & CashTransaction hard deleted, Installment restored, AuditLog created
    const approveRes = await request(app)
      .post(`/api/collections/reversal-requests/${delReqId}/approve`)
      .set('Authorization', `Bearer ${managerPlToken}`)
      .send({ reviewNotes: 'Verified with borrower' })
      .expect(200);

    expect(await Payment.findById(payment._id)).toBeNull();
    expect(await CashTransaction.findOne({ relatedEntityId: payment._id })).toBeNull();
    const restoredInst: any = await Installment.findById(inst._id).lean();
    expect(restoredInst.paidAmount).toBe(0);
    expect(restoredInst.balanceAmount).toBe(1150);

    const logId = approveRes.body.log._id;
    expect(approveRes.body.log.receiptNumber).toBe('RCP-TEST-0001');
    expect(approveRes.body.log.requestedByName).toBe('PL Staff');
    expect(approveRes.body.log.approvedByName).toBe('PL Manager');

    // 5. Branch Manager can VIEW logs, but CANNOT delete (403)
    const mgrLogs = await request(app)
      .get('/api/logs')
      .set('Authorization', `Bearer ${managerPlToken}`)
      .expect(200);
    expect(mgrLogs.body.logs.some((l: any) => String(l._id) === String(logId))).toBe(true);

    await request(app)
      .delete(`/api/logs/${logId}`)
      .set('Authorization', `Bearer ${managerPlToken}`)
      .expect(403);

    // 6. Main Admin CAN delete log (200)
    await request(app)
      .delete(`/api/logs/${logId}`)
      .set('Authorization', `Bearer ${mainAdminToken}`)
      .expect(200);
    expect(await AuditLog.findById(logId)).toBeNull();
  });

  it('creates transfer & reversal notifications, marks read, and keeps distinct branch-coded transfer IDs', async () => {
    const trfRes = await request(app)
      .post('/api/transfers')
      .set('Authorization', `Bearer ${mainAdminToken}`)
      .send({
        sourceBranchId: plBranchId,
        destinationBranchId: mdBranchId,
        amount: 5000,
        accountType: 'CASH',
        purpose: 'Test transfer'
      })
      .expect(201);
    expect(trfRes.body.transfer.transferNumber).toMatch(/^ATH-PL-TRF-/);
    expect(trfRes.body.transfer.counterpartTransferNumber).toMatch(/^ATH-MD-TRF-/);

    const mdNotifs = await request(app)
      .get('/api/notifications')
      .set('Authorization', `Bearer ${mainAdminToken}`)
      .expect(200);
    expect(mdNotifs.body.notifications.some((n: any) => n.type === 'TRANSFER_INITIATED')).toBe(true);

    await request(app)
      .post('/api/notifications/mark-all-read')
      .set('Authorization', `Bearer ${mainAdminToken}`)
      .expect(200);

    const mdNotifsAfter = await request(app)
      .get('/api/notifications')
      .set('Authorization', `Bearer ${mainAdminToken}`)
      .expect(200);
    expect(mdNotifsAfter.body.notifications.filter((n: any) => !n.isLivePendingTransfer && !n.isRead).length).toBe(0);
  });
});
