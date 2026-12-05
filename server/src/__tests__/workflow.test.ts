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
import { Expense } from '../models/Expense';
import { CollectionDeletionRequest } from '../models/CollectionDeletionRequest';
import { AuditLog } from '../models/AuditLog';

let mongod: MongoMemoryServer;
let plBranchId: string;
let mdBranchId: string;
let mainAdminToken: string;
let branchAdminPlToken: string;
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

    const [mainAdmin, branchAdminPl, managerPl, staffPl, staffMd] = await Promise.all([
      User.create({ username: 'admin_test', passwordHash: 'hashed_pw', name: 'Main Admin', role: 'MAIN_ADMIN', branchId: null }),
      User.create({ username: 'badmin_pl', passwordHash: 'hashed_pw', name: 'PL Branch Admin', role: 'BRANCH_ADMIN', branchId: plBranch._id }),
      User.create({ username: 'mgr_pl', passwordHash: 'hashed_pw', name: 'PL Manager', role: 'BRANCH_MANAGER', branchId: plBranch._id }),
      User.create({ username: 'staff_pl', passwordHash: 'hashed_pw', name: 'PL Staff', role: 'COLLECTION_STAFF', branchId: plBranch._id }),
      User.create({ username: 'staff_md', passwordHash: 'hashed_pw', name: 'MD Staff', role: 'COLLECTION_STAFF', branchId: mdBranch._id })
    ]);

    staffPlId = String(staffPl._id);
    staffMdId = String(staffMd._id);
    mainAdminToken = signToken(mainAdmin);
    branchAdminPlToken = signToken(branchAdminPl);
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

    // 5. Branch Manager & Branch Admin CANNOT delete logs or reversal requests (Main Admin only -> 403)
    const mgrLogs = await request(app)
      .get('/api/logs')
      .set('Authorization', `Bearer ${managerPlToken}`)
      .expect(200);
    expect(mgrLogs.body.logs.some((l: any) => String(l._id) === String(logId))).toBe(true);

    await request(app)
      .delete(`/api/logs/${logId}`)
      .set('Authorization', `Bearer ${managerPlToken}`)
      .expect(403);

    await request(app)
      .delete(`/api/logs/${logId}`)
      .set('Authorization', `Bearer ${branchAdminPlToken}`)
      .expect(403);

    await request(app)
      .delete(`/api/collections/reversal-requests/${delReqId}`)
      .set('Authorization', `Bearer ${branchAdminPlToken}`)
      .expect(403);

    // 6. Main Admin CAN delete log (200) -> removes BOTH AuditLog and CollectionDeletionRequest
    await request(app)
      .delete(`/api/logs/${logId}`)
      .set('Authorization', `Bearer ${mainAdminToken}`)
      .expect(200);
    expect(await AuditLog.findById(logId)).toBeNull();
    expect(await CollectionDeletionRequest.findById(delReqId)).toBeNull();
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

  it('sends Next Action Date follow-up notification to assigned staff, branch manager, branch admin, and main admin', async () => {
    const cust = await Customer.create({
      branchId: plBranchId,
      customerId: 'ATH-PL-CUST-8888',
      name: 'FollowUp Borrower',
      phone: '9888888888',
      address: 'Pollachi Center'
    });
    const grp = await Group.create({
      branchId: plBranchId,
      groupCode: 888,
      name: 'SUNRISE GROUP',
      collectionDay: 'FRIDAY',
      staffId: staffPlId,
      staffName: 'PL Staff'
    });
    const loan = await Loan.create({
      branchId: plBranchId,
      loanNumber: 'ATH-PL-LN-8888',
      customerId: cust._id,
      groupId: grp._id,
      principal: 10000,
      interestRate: 15,
      interestAmount: 1500,
      totalPayable: 11500,
      tenureWeeks: 10,
      installmentAmount: 1150,
      outstandingPrincipal: 10000,
      outstandingInterest: 1500,
      outstandingTotal: 11500,
      status: 'LIVE_OD',
      assignedStaffId: staffPlId,
      assignedStaffName: 'PL Staff',
      disbursementDate: new Date('2026-01-01T00:00:00Z'),
      firstDueDate: new Date('2026-01-09T00:00:00Z')
    });
    await Installment.create({
      loanId: loan._id,
      customerId: cust._id,
      groupId: grp._id,
      branchId: plBranchId,
      installmentNumber: 1,
      dueDate: new Date('2026-01-09T00:00:00Z'),
      expectedAmount: 1150,
      balanceAmount: 1150,
      status: 'OVERDUE'
    });

    await request(app)
      .post('/api/pending/follow-up')
    const nowIst = new Date(Date.now() + 5.5 * 3600 * 1000);
    const todayIso = nowIst.toISOString().split('T')[0];
    const [tY, tM, tD] = todayIso.split('-');
    const todayDisplay = `${tD}-${tM}-${tY}`;

    const tomorrowIst = new Date(nowIst.getTime() + 24 * 3600 * 1000);
    const tomorrowIso = tomorrowIst.toISOString().split('T')[0];
    const [mY, mM, mD] = tomorrowIso.split('-');
    const tomorrowDisplay = `${mD}-${mM}-${mY}`;

    // 1. Tomorrow's Next Action Date should be scheduled for 12:00 AM IST tomorrow (NOT visible today)
    await request(app)
      .post('/api/pending/follow-up')
      .set('Authorization', `Bearer ${managerPlToken}`)
      .send({
        id: String(loan._id),
        loanId: String(loan._id),
        branchId: plBranchId,
        pageKey: 'pending',
        remarks: `Next Action Date: ${tomorrowDisplay} - Promised tomorrow`,
        nextFollowUpDate: tomorrowIso,
        status: 'LIVE_OD'
      })
      .expect(200);

    const checkUserReceivesFollowUp = async (token: string, shouldReceive: boolean, expectedDateDisplay: string, expectedRemark: string) => {
      const res = await request(app)
        .get('/api/notifications')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      const found = res.body.notifications.find(
        (n: any) =>
          n.type === 'FOLLOW_UP_ACTION' &&
          String(n.message || '').includes('FollowUp Borrower') &&
          String(n.message || '').includes('SUNRISE GROUP') &&
          String(n.message || '').includes('PL Staff') &&
          String(n.message || '').includes(expectedRemark) &&
          String(n.message || '').includes(expectedDateDisplay) &&
          String(n.message || '').includes('1,150')
      );
      expect(Boolean(found)).toBe(shouldReceive);
      if (shouldReceive) {
        expect(found.isRead).toBe(false);
      }
    };

    await Promise.all([
      checkUserReceivesFollowUp(staffPlToken, false, tomorrowDisplay, 'Promised tomorrow'),
      checkUserReceivesFollowUp(managerPlToken, false, tomorrowDisplay, 'Promised tomorrow'),
      checkUserReceivesFollowUp(mainAdminToken, false, tomorrowDisplay, 'Promised tomorrow')
    ]);

    // 2. Today's Next Action Date triggers immediately (12:00 AM IST today <= now), unread by default
    await request(app)
      .post('/api/pending/follow-up')
      .set('Authorization', `Bearer ${managerPlToken}`)
      .send({
        id: String(loan._id),
        loanId: String(loan._id),
        branchId: plBranchId,
        pageKey: 'pending',
        remarks: `Next Action Date: ${todayDisplay} - Promised to pay on visit`,
        nextFollowUpDate: todayIso,
        status: 'LIVE_OD'
      })
      .expect(200);

    await Promise.all([
      checkUserReceivesFollowUp(staffPlToken, true, todayDisplay, 'Promised to pay on visit'),
      checkUserReceivesFollowUp(managerPlToken, true, todayDisplay, 'Promised to pay on visit'),
      checkUserReceivesFollowUp(branchAdminPlToken, true, todayDisplay, 'Promised to pay on visit'),
      checkUserReceivesFollowUp(mainAdminToken, true, todayDisplay, 'Promised to pay on visit'),
      checkUserReceivesFollowUp(staffMdToken, false, todayDisplay, 'Promised to pay on visit')
    ]);

    // 3. Only MAIN_ADMIN can delete notifications for all users
    const mainNotifsRes = await request(app)
      .get('/api/notifications')
      .set('Authorization', `Bearer ${mainAdminToken}`)
      .expect(200);
    const followUpNotif = mainNotifsRes.body.notifications.find((n: any) => n.type === 'FOLLOW_UP_ACTION');
    expect(followUpNotif).toBeTruthy();

    await request(app)
      .delete(`/api/notifications/${followUpNotif.id}/all`)
      .set('Authorization', `Bearer ${branchAdminPlToken}`)
      .expect(403);

    await request(app)
      .delete('/api/notifications/all')
      .set('Authorization', `Bearer ${managerPlToken}`)
      .expect(403);

    await request(app)
      .delete(`/api/notifications/${followUpNotif.id}/all`)
      .set('Authorization', `Bearer ${mainAdminToken}`)
      .expect(200);

    // Verify deleted for ALL recipients (including assigned COLLECTION_STAFF)
    await Promise.all([
      checkUserReceivesFollowUp(staffPlToken, false, todayDisplay, 'Promised to pay on visit'),
      checkUserReceivesFollowUp(managerPlToken, false, todayDisplay, 'Promised to pay on visit'),
      checkUserReceivesFollowUp(branchAdminPlToken, false, todayDisplay, 'Promised to pay on visit'),
      checkUserReceivesFollowUp(mainAdminToken, false, todayDisplay, 'Promised to pay on visit')
    ]);
  });

  it('records full contractual collection without reducing interest and auto-creates an approved Interest Discount expense', async () => {
    const cust = await Customer.create({
      branchId: plBranchId,
      customerId: 'ATH-PL-CUST-7777',
      name: 'Settle Borrower',
      phone: '9777777777',
      address: 'Pollachi Town'
    });
    const grp = await Group.create({
      branchId: plBranchId,
      groupCode: 777,
      name: 'SETTLE GROUP',
      collectionDay: 'FRIDAY',
      staffId: staffPlId,
      staffName: 'PL Staff'
    });
    const loan = await Loan.create({
      branchId: plBranchId,
      loanNumber: 'ATH-PL-LN-7777',
      customerId: cust._id,
      groupId: grp._id,
      principal: 2000,
      interestRate: 20,
      interestAmount: 400,
      savingsAmount: 0,
      totalPayable: 2400,
      tenureWeeks: 4,
      installmentAmount: 650,
      outstandingPrincipal: 1500,
      outstandingInterest: 250,
      outstandingTotal: 1750,
      totalPaid: 650,
      status: 'ACTIVE',
      assignedStaffId: staffPlId,
      assignedStaffName: 'PL Staff'
    });
    await Installment.create([
      { loanId: loan._id, customerId: cust._id, groupId: grp._id, branchId: plBranchId, installmentNumber: 1, dueDate: new Date('2026-11-01T00:00:00Z'), expectedAmount: 650, allocatedPrincipal: 500, allocatedInterest: 150, allocatedSavings: 0, paidAmount: 650, balanceAmount: 0, status: 'PAID' },
      { loanId: loan._id, customerId: cust._id, groupId: grp._id, branchId: plBranchId, installmentNumber: 2, dueDate: new Date('2026-11-08T00:00:00Z'), expectedAmount: 650, allocatedPrincipal: 500, allocatedInterest: 150, allocatedSavings: 0, paidAmount: 0, balanceAmount: 650, status: 'PENDING' },
      { loanId: loan._id, customerId: cust._id, groupId: grp._id, branchId: plBranchId, installmentNumber: 3, dueDate: new Date('2026-11-15T00:00:00Z'), expectedAmount: 600, allocatedPrincipal: 500, allocatedInterest: 100, allocatedSavings: 0, paidAmount: 0, balanceAmount: 600, status: 'PENDING' },
      { loanId: loan._id, customerId: cust._id, groupId: grp._id, branchId: plBranchId, installmentNumber: 4, dueDate: new Date('2026-11-22T00:00:00Z'), expectedAmount: 500, allocatedPrincipal: 500, allocatedInterest: 0, allocatedSavings: 0, paidAmount: 0, balanceAmount: 500, status: 'PENDING' }
    ]);

    const branchBefore: any = await Branch.findById(plBranchId).lean();
    const cashBefore = Number(branchBefore?.cashBalance || 0);

    const res = await request(app)
      .post(`/api/loans/${loan._id}/settle`)
      .set('Authorization', `Bearer ${mainAdminToken}`)
      .send({
        paymentMethod: 'CASH',
        discountAmount: 100,
        settlementAmount: 1650,
        remarks: 'Pre-close discount Rs.100'
      })
      .expect(200);

    // Full contractual amount collected (never reduced from Interest)
    expect(res.body.payment.amount).toBe(1750);
    const allocs = res.body.payment.allocations;
    const sumP = allocs.reduce((s: number, a: any) => s + a.principalPortion, 0);
    const sumI = allocs.reduce((s: number, a: any) => s + a.interestPortion, 0);
    expect(sumP).toBe(1500);
    expect(sumI).toBe(250);

    const updatedLoan: any = await Loan.findById(loan._id).lean();
    expect(updatedLoan.status).toBe('SETTLED');
    expect(updatedLoan.totalPaid).toBe(2400);
    expect(updatedLoan.earlySettlementDiscount).toBe(100);

    const inst2: any = await Installment.findOne({ loanId: loan._id, installmentNumber: 2 }).lean();
    const inst3: any = await Installment.findOne({ loanId: loan._id, installmentNumber: 3 }).lean();
    const inst4: any = await Installment.findOne({ loanId: loan._id, installmentNumber: 4 }).lean();
    expect(inst2.paidAmount).toBe(650);
    expect(inst3.paidAmount).toBe(600);
    expect(inst4.status).toBe('PAID');
    expect(inst4.paidAmount).toBe(500);

    // Auto-created Expense + Cashbook DEBIT for discount
    const exp: any = await Expense.findOne({ branchId: plBranchId, billRef: res.body.payment.receiptNumber }).lean();
    expect(exp).toBeTruthy();
    expect(exp.category).toBe('INTEREST_DISCOUNT');
    expect(exp.amount).toBe(100);
    expect(exp.status).toBe('APPROVED');

    const expCashTx: any = await CashTransaction.findOne({ branchId: plBranchId, relatedEntityType: 'EXPENSE', relatedEntityId: exp._id }).lean();
    expect(expCashTx).toBeTruthy();
    expect(expCashTx.type).toBe('DEBIT');
    expect(expCashTx.amount).toBe(100);

    // Net vault cash increase = 1750 - 100 = 1650
    const branchAfter: any = await Branch.findById(plBranchId).lean();
    expect(Number(branchAfter?.cashBalance || 0) - cashBefore).toBe(1650);
  });

  it('computes strict route-date Expected, Collected, and Remaining on Collections and parses Next Action Date from remarks', async () => {
    const cust1 = await Customer.create({
      branchId: plBranchId,
      customerId: 'ATH-PL-CUST-8801',
      name: 'OnDate Borrower',
      phone: '9888888801',
      address: 'Pollachi'
    });
    const cust2 = await Customer.create({
      branchId: plBranchId,
      customerId: 'ATH-PL-CUST-8802',
      name: 'OffDate Borrower',
      phone: '9888888802',
      address: 'Pollachi'
    });
    const grp = await Group.create({
      branchId: plBranchId,
      groupCode: 880,
      name: 'ROUTE MATH GROUP',
      collectionDay: 'THURSDAY',
      staffId: staffPlId,
      staffName: 'PL Staff'
    });
    const thursdayRouteDate = new Date(Date.now() + 5.5 * 3600 * 1000);
    // Find current week Thursday in IST to hit exact default date of ?weekday=THURSDAY
    const dayIdx = thursdayRouteDate.getUTCDay();
    const daysToThu = (4 - dayIdx + 7) % 7;
    const thuIst = new Date(thursdayRouteDate.getTime() + daysToThu * 24 * 3600 * 1000);
    const thuIso = thuIst.toISOString().split('T')[0];
    const thuDueUtc = new Date(`${thuIso}T00:00:00.000Z`);
    const prevDateUtc = new Date(thuDueUtc.getTime() - 2 * 24 * 3600 * 1000);

    const loan1 = await Loan.create({
      branchId: plBranchId,
      loanNumber: 'ATH-PL-LN-8801',
      customerId: cust1._id,
      groupId: grp._id,
      principal: 1000,
      interestRate: 10,
      interestAmount: 100,
      savingsAmount: 0,
      totalPayable: 1100,
      tenureWeeks: 2,
      installmentAmount: 550,
      outstandingPrincipal: 1000,
      outstandingInterest: 100,
      outstandingTotal: 1100,
      totalPaid: 0,
      status: 'ACTIVE',
      disbursedDate: new Date(prevDateUtc.getTime() - 14 * 24 * 3600 * 1000),
      collectionDay: 'THURSDAY',
      assignedStaffId: staffPlId,
      assignedStaffName: 'PL Staff'
    });
    const loan2 = await Loan.create({
      branchId: plBranchId,
      loanNumber: 'ATH-PL-LN-8802',
      customerId: cust2._id,
      groupId: grp._id,
      principal: 1000,
      interestRate: 10,
      interestAmount: 100,
      savingsAmount: 0,
      totalPayable: 1100,
      tenureWeeks: 2,
      installmentAmount: 550,
      outstandingPrincipal: 500,
      outstandingInterest: 50,
      outstandingTotal: 550,
      totalPaid: 550,
      status: 'ACTIVE',
      disbursedDate: new Date(prevDateUtc.getTime() - 14 * 24 * 3600 * 1000),
      collectionDay: 'THURSDAY',
      assignedStaffId: staffPlId,
      assignedStaffName: 'PL Staff'
    });

    await Installment.create([
      {
        loanId: loan1._id, customerId: cust1._id, groupId: grp._id, branchId: plBranchId,
        installmentNumber: 1, dueDate: thuDueUtc, expectedAmount: 550,
        allocatedPrincipal: 500, allocatedInterest: 50, allocatedSavings: 0,
        paidAmount: 0, balanceAmount: 550, status: 'PENDING'
      },
      {
        loanId: loan2._id, customerId: cust2._id, groupId: grp._id, branchId: plBranchId,
        installmentNumber: 1, dueDate: thuDueUtc, expectedAmount: 550,
        allocatedPrincipal: 500, allocatedInterest: 50, allocatedSavings: 0,
        paidAmount: 550, balanceAmount: 0, status: 'PAID', paidDate: prevDateUtc
      }
    ]);

    const sheetRes = await request(app)
      .get(`/api/collections/daily-sheet?weekday=THURSDAY&branchId=${plBranchId}&mode=ALL&date=${thuIso}`)
      .set('Authorization', `Bearer ${mainAdminToken}`)
      .expect(200);

    const gRow = (sheetRes.body.groups || []).find((g: any) => String(g.group?._id) === String(grp._id));
    expect(gRow).toBeTruthy();
    // Both have Thursday dueDate (550 + 550 = 1100), loan2 paid off-date so collectedToday must be 0, loan1 unpaid so remainingDue = 550
    expect(gRow.expectedTotal).toBe(1100);
    expect(gRow.collectedToday).toBe(0);
    expect(gRow.remainingDue).toBe(550);
    const offMem = gRow.members.find((m: any) => String(m.loanId) === String(loan2._id));
    expect(offMem.routeExpected).toBe(550);
    expect(offMem.todayPaid).toBe(0);
    expect(offMem.routeRemaining).toBe(0);

    // Closed/Settled loan paid on an earlier date must NOT show up or inflate Expected Due on a later route date
    const custClosed = await Customer.create({
      branchId: plBranchId,
      customerId: 'ATH-PL-CUST-8803',
      name: 'Earlier Closed Borrower',
      phone: '9888888803',
      address: 'Pollachi'
    });
    const closedLoan = await Loan.create({
      branchId: plBranchId,
      loanNumber: 'ATH-PL-LN-8803',
      customerId: custClosed._id,
      groupId: grp._id,
      principal: 1000,
      interestRate: 10,
      interestAmount: 100,
      savingsAmount: 0,
      totalPayable: 1100,
      tenureWeeks: 1,
      installmentAmount: 1100,
      outstandingPrincipal: 0,
      outstandingInterest: 0,
      outstandingTotal: 0,
      totalPaid: 1100,
      status: 'CLOSED',
      disbursedDate: new Date(prevDateUtc.getTime() - 14 * 24 * 3600 * 1000),
      closedDate: prevDateUtc,
      collectionDay: 'THURSDAY',
      assignedStaffId: staffPlId,
      assignedStaffName: 'PL Staff'
    });
    await Installment.create({
      loanId: closedLoan._id, customerId: custClosed._id, groupId: grp._id, branchId: plBranchId,
      installmentNumber: 1, dueDate: thuDueUtc, expectedAmount: 1100,
      allocatedPrincipal: 1000, allocatedInterest: 100, allocatedSavings: 0,
      paidAmount: 1100, balanceAmount: 0, status: 'PAID', paidDate: prevDateUtc
    });

    const sheetAfterClosed = await request(app)
      .get(`/api/collections/daily-sheet?weekday=THURSDAY&branchId=${plBranchId}&mode=ALL&date=${thuIso}`)
      .set('Authorization', `Bearer ${mainAdminToken}`)
      .expect(200);
    const gRow2 = (sheetAfterClosed.body.groups || []).find((g: any) => String(g.group?._id) === String(grp._id));
    expect(gRow2.expectedTotal).toBe(1100);
    expect(gRow2.members.some((m: any) => String(m.loanId) === String(closedLoan._id))).toBe(false);
  });
});
