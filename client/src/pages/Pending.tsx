import React, { useState, useEffect, useMemo } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { 
  Phone, 
  MessageSquare, 
  Search, 
  Filter, 
  ArrowUp, 
  ArrowDown, 
  ArrowUpDown,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight
} from 'lucide-react';
import { api } from '../services/api';
import { useBranch } from '../context/BranchContext';
import { useAuth } from '../context/AuthContext';
import { usePagePermission } from '../hooks/usePagePermission';
import { extractBranchId, getPageCapabilities } from '../utils/permissions';
import { useDebounce } from '../hooks/useDebounce';
import { GlassStatCardSkeleton } from '../components/GlassStatCardSkeleton';
import { useProgressiveRender } from '../utils/useProgressiveRender';
import { ShowFilterBar } from '../components/ShowFilterBar';
import { isMonthlyLoan } from '../utils/scheduleLabel';

const DAYS = ['ALL', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY', 'MONTHLY'];

const GlassPendingTableSkeleton: React.FC = () => (
  <>
    {[1, 2, 3, 4, 5, 6].map((rowIdx) => (
      <tr key={rowIdx} className="border-b border-[#ece3d4]/70 dark:border-amber-900/20 animate-pulse">
        <td colSpan={12} className="px-4 py-3.5">
          <div className="flex items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="h-3.5 w-28 bg-stone-300 dark:bg-stone-700 rounded-md" />
              <div className="h-2.5 w-20 bg-stone-200 dark:bg-stone-800 rounded" />
            </div>
            <div className="h-3.5 w-24 bg-stone-200 dark:bg-stone-800 rounded-md" />
            <div className="h-6 w-20 bg-stone-200 dark:bg-stone-800 rounded-lg hidden md:block" />
            <div className="h-4 w-16 bg-rose-500/20 rounded-md" />
            <div className="h-4 w-16 bg-emerald-500/20 rounded-md" />
            <div className="h-4 w-20 bg-amber-500/20 rounded-md" />
            <div className="h-6 w-16 bg-stone-200 dark:bg-stone-800 rounded-lg" />
            <div className="h-7 w-20 bg-amber-500/20 rounded-xl" />
          </div>
        </td>
      </tr>
    ))}
  </>
);

export const Pending: React.FC = () => {
  const { selectedBranchId } = useBranch();
  const { user } = useAuth();
  const { canEdit: pageCanEdit } = usePagePermission('pending');
  const queryClient = useQueryClient();
  const [selectedDay, setSelectedDay] = useState('ALL');
  const [staffFilter, setStaffFilter] = useState('ALL');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'LIVE_OD' | 'CLOSED_OD' | 'BAD_DEBT'>('ALL');
  const [search, setSearch] = useState('');
  const debouncedSearch = useDebounce(search, 300);
  const [selectedFollowUp, setSelectedFollowUp] = useState<any | null>(null);
  const [remarks, setRemarks] = useState('');
  const [nextDate, setNextDate] = useState('');
  const [amountPaidNow, setAmountPaidNow] = useState('');
  const [actionStatus, setActionStatus] = useState<'RESOLVED' | 'PARTIAL' | 'LIVE_OD' | 'CLOSED_OD' | 'BAD_DEBT'>('LIVE_OD');
  const [followUpError, setFollowUpError] = useState<string | null>(null);
  const [sortCol, setSortCol] = useState<string>('customerName');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
  const [pageSize, setPageSize] = useState<number | 'ALL'>(50);
  const [currentPage, setCurrentPage] = useState<number>(1);

  useEffect(() => {
    setCurrentPage(1);
  }, [selectedDay, statusFilter, staffFilter, debouncedSearch, pageSize, selectedBranchId]);

  const handleSort = (col: string) => {
    if (sortCol === col) {
      setSortDir(prev => prev === 'asc' ? 'desc' : 'asc');
    } else {
      setSortCol(col);
      setSortDir('asc');
    }
  };

  const { data: staffUsersData } = useQuery({
    queryKey: ['staffUsersList', selectedBranchId],
    queryFn: () => api.getUsers({ role: 'COLLECTION_STAFF', branchId: selectedBranchId }),
    staleTime: 5 * 60 * 1000
  });

  const { data, isLoading } = useQuery({
    queryKey: ['pendingFollowUps', selectedBranchId, selectedDay, statusFilter, staffFilter, debouncedSearch],
    queryFn: () => api.getPending({
      branchId: selectedBranchId,
      weekday: selectedDay !== 'ALL' ? selectedDay : undefined,
      status: statusFilter,
      staffId: staffFilter !== 'ALL' ? staffFilter : undefined,
      search: debouncedSearch.trim() || undefined
    }),
    staleTime: 30 * 1000
  });

  const followUpMutation = useMutation({
    mutationFn: (body: any) => api.recordFollowUp(body),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['pendingFollowUps'] });
      queryClient.invalidateQueries({ queryKey: ['dailySheet'] });
      queryClient.invalidateQueries({ queryKey: ['dailyLedger'] });
      queryClient.invalidateQueries({ queryKey: ['loans'] });
      setFollowUpError(null);
      setSelectedFollowUp(null);
      setRemarks('');
      setNextDate('');
      setAmountPaidNow('');
    },
    onError: (err: any) => {
      setFollowUpError(err?.message || 'Failed to save follow-up remarks. Please try again.');
    }
  });

  const handleOpenFollowUp = (item: any) => {
    setFollowUpError(null);
    setSelectedFollowUp(item);
    setRemarks(item.remarks || '');
    setNextDate(item.nextFollowUpDate ? item.nextFollowUpDate.split('T')[0] : '');
    setAmountPaidNow('');
    setActionStatus(
      item.status === 'BAD_DEBT' ? 'BAD_DEBT' :
      item.status === 'RESOLVED' ? 'RESOLVED' :
      item.status === 'PARTIAL' ? 'PARTIAL' :
      item.status === 'CLOSED_OD' ? 'CLOSED_OD' : 'LIVE_OD'
    );
  };

  const handleAmountPaidChange = (val: string) => {
    setAmountPaidNow(val);
    const num = parseFloat(val);
    if (!isNaN(num) && num > 0) {
      if (selectedFollowUp && num >= selectedFollowUp.actualPending) {
        setActionStatus('RESOLVED');
      } else if (selectedFollowUp?.status !== 'BAD_DEBT') {
        setActionStatus('PARTIAL');
      }
    } else {
      if (actionStatus !== 'BAD_DEBT') {
        setActionStatus(selectedFollowUp?.status === 'CLOSED_OD' ? 'CLOSED_OD' : 'LIVE_OD');
      }
    }
  };

  const handleFollowUpSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanRemarks = remarks.trim();
    if (!selectedFollowUp || !cleanRemarks) {
      setFollowUpError('Please enter follow-up remarks before saving.');
      return;
    }
    setFollowUpError(null);
    const resolvedRowBranch =
      extractBranchId(selectedFollowUp.branchId) ||
      (selectedBranchId && selectedBranchId !== 'ALL' ? selectedBranchId : undefined);
    followUpMutation.mutate({
      id: selectedFollowUp._id,
      loanId: selectedFollowUp.loanId || undefined,
      branchId: resolvedRowBranch,
      customerKnown: selectedFollowUp.customerKnown ?? selectedFollowUp.actualPending ?? 0,
      remarks: cleanRemarks,
      nextFollowUpDate: nextDate || undefined,
      amountPaidNow: amountPaidNow ? parseFloat(amountPaidNow) : 0,
      status: actionStatus
    });
  };

  const followUps = data?.followUps || [];
  const summary = data?.summary || {};

  const sortedFollowUps = useMemo(() => {
    return [...followUps].sort((a: any, b: any) => {
      if (sortCol === 'customerName') {
        const cmp = (a.customerName || '').localeCompare(b.customerName || '');
        return sortDir === 'asc' ? cmp : -cmp;
      }
      if (sortCol === 'groupName') {
        const cmp = (a.groupName || '').localeCompare(b.groupName || '');
        return sortDir === 'asc' ? cmp : -cmp;
      }
      if (sortCol === 'status') {
        const cmp = (a.status || '').localeCompare(b.status || '');
        return sortDir === 'asc' ? cmp : -cmp;
      }
      if (sortCol === 'overdueWeeks') {
        const numA = Number(a.overdueWeeks) || 0;
        const numB = Number(b.overdueWeeks) || 0;
        return sortDir === 'asc' ? numA - numB : numB - numA;
      }
      if (sortCol === 'actualPending') {
        const numA = Number(a.actualPending) || 0;
        const numB = Number(b.actualPending) || 0;
        return sortDir === 'asc' ? numA - numB : numB - numA;
      }
      if (sortCol === 'totalSavings') {
        const numA = Number(a.totalSavings) || 0;
        const numB = Number(b.totalSavings) || 0;
        return sortDir === 'asc' ? numA - numB : numB - numA;
      }
      if (sortCol === 'balancePending') {
        const numA = Number(a.balancePending) || 0;
        const numB = Number(b.balancePending) || 0;
        return sortDir === 'asc' ? numA - numB : numB - numA;
      }
      if (sortCol === 'staffName') {
        const cmp = (a.staffName || '').localeCompare(b.staffName || '');
        return sortDir === 'asc' ? cmp : -cmp;
      }
      if (sortCol === 'customerPhone') {
        const cmp = (a.customerPhone || '').localeCompare(b.customerPhone || '', undefined, { numeric: true });
        return sortDir === 'asc' ? cmp : -cmp;
      }
      if (sortCol === 'nomineePhone') {
        const cmp = (a.nomineePhone || '').localeCompare(b.nomineePhone || '', undefined, { numeric: true });
        return sortDir === 'asc' ? cmp : -cmp;
      }
      if (sortCol === 'remarks') {
        const cmp = (a.remarks || '').localeCompare(b.remarks || '');
        return sortDir === 'asc' ? cmp : -cmp;
      }
      return 0;
    });
  }, [followUps, sortCol, sortDir]);

  const totalCount = sortedFollowUps.length;
  const totalPages = pageSize === 'ALL' ? 1 : Math.max(1, Math.ceil(totalCount / pageSize));
  const startIndex = pageSize === 'ALL' ? 0 : (currentPage - 1) * pageSize;
  const endIndex = pageSize === 'ALL' ? totalCount : Math.min(startIndex + pageSize, totalCount);

  const pagedFollowUps = useMemo(() => {
    if (pageSize === 'ALL') return sortedFollowUps;
    return sortedFollowUps.slice(startIndex, endIndex);
  }, [sortedFollowUps, startIndex, endIndex, pageSize]);

  const visiblePendingCount = useProgressiveRender(pagedFollowUps.length, 15, 25, Boolean(debouncedSearch.trim()));
  const renderedFollowUps = useMemo(
    () => pagedFollowUps.slice(0, visiblePendingCount),
    [pagedFollowUps, visiblePendingCount]
  );

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h2 className="text-2xl font-black text-slate-900 tracking-tight">Overdue & Bad Debts Collections</h2>
          <p className="text-xs text-slate-500">
            Real-time delinquency tracking and bad debts management across weekday routes, customer-known reconciliation, and staff action logs
          </p>
        </div>

        {/* Page Size Selector at Top Right */}
        <div className="flex items-center gap-1.5 shrink-0 self-start sm:self-center">
          <span className="text-[11px] text-stone-500 font-bold uppercase tracking-wider">Per Page:</span>
          {([50, 100, 200, 'ALL'] as (number | 'ALL')[]).map((size) => (
            <button
              key={size}
              type="button"
              onClick={() => { setPageSize(size); setCurrentPage(1); }}
              className={`px-2.5 py-1 text-xs font-bold rounded-lg transition cursor-pointer ${
                pageSize === size
                  ? 'bg-amber-600 text-white shadow-xs'
                  : 'bg-white text-stone-700 border border-[#ded3be] hover:bg-stone-100'
              }`}
            >
              {size === 'ALL' ? `All (${totalCount})` : size}
            </button>
          ))}
        </div>
      </div>

      {/* Weekday Route Tabs & Search */}
      <div className="flex items-center gap-2 overflow-x-auto pb-1">
        {DAYS.map((day) => (
          <button
            key={day}
            onClick={() => setSelectedDay(day)}
            className={`px-4 py-2 rounded-xl text-xs font-bold transition whitespace-nowrap cursor-pointer ${selectedDay === day
                ? 'bg-[#251b14] dark:bg-amber-600 text-amber-300 dark:text-white shadow-xs border border-amber-800/60 dark:border-amber-500'
                : 'bg-white dark:bg-[#23160e] border border-slate-200 dark:border-[#442a1b] text-slate-600 dark:text-stone-300 hover:bg-slate-50 dark:hover:bg-[#2c1c12]'
              }`}
          >
            {day === 'ALL' ? 'All Weekdays' : `${day} Route`}
          </button>
        ))}
      </div>

      {/* Category / Status Filter Switcher + Show Staff + Search */}
      <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
        <div className="flex items-center gap-1.5 bg-[#fdfbf7] p-1.5 rounded-2xl border border-[#ded3be] shadow-xs flex-wrap">
          <span className="text-xs font-bold text-stone-600 px-2 flex items-center gap-1.5">
            <Filter className="w-3.5 h-3.5 text-amber-700" />
            View:
          </span>
          <button
            type="button"
            onClick={() => setStatusFilter('ALL')}
            className={`px-3 py-1.5 rounded-xl text-xs font-bold transition cursor-pointer whitespace-nowrap ${
              statusFilter === 'ALL'
                ? 'bg-[#251b14] text-amber-300 shadow-xs'
                : 'text-stone-700 hover:text-stone-900'
            }`}
          >
            All Accounts ({summary.totalRecords || 0})
          </button>
          <button
            type="button"
            onClick={() => setStatusFilter('LIVE_OD')}
            className={`px-3 py-1.5 rounded-xl text-xs font-bold transition cursor-pointer whitespace-nowrap ${
              statusFilter === 'LIVE_OD'
                ? 'bg-amber-700 text-white shadow-xs'
                : 'text-stone-700 hover:text-stone-900'
            }`}
            title="Overdue within regular tenure (last installment date NOT crossed)"
          >
            Live OD ({summary.totalLiveOdCount ?? 0})
          </button>
          <button
            type="button"
            onClick={() => setStatusFilter('CLOSED_OD')}
            className={`px-3 py-1.5 rounded-xl text-xs font-bold transition cursor-pointer whitespace-nowrap ${
              statusFilter === 'CLOSED_OD'
                ? 'bg-rose-900 text-rose-100 shadow-xs'
                : 'text-stone-700 hover:text-stone-900'
            }`}
            title="Post-maturity overdue (last installment date crossed)"
          >
            Closed OD ({summary.totalClosedOdCount ?? 0})
          </button>
          <button
            type="button"
            onClick={() => setStatusFilter('BAD_DEBT')}
            className={`px-3 py-1.5 rounded-xl text-xs font-bold transition cursor-pointer whitespace-nowrap ${
              statusFilter === 'BAD_DEBT'
                ? 'bg-purple-900 text-purple-100 shadow-xs'
                : 'text-stone-700 hover:text-stone-900'
            }`}
          >
            Bad Debts ({summary.totalBadDebtsCount || 0})
          </button>
        </div>

        <div className="flex flex-wrap sm:flex-nowrap items-center justify-between xl:justify-end gap-2.5 shrink-0">
          <ShowFilterBar
            staffList={staffUsersData?.users || []}
            staffValue={staffFilter}
            onStaffChange={setStaffFilter}
            className="shrink-0"
          />

          {/* Search Bar */}
          <div className="relative w-full sm:w-56 md:w-64 shrink-0">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5 pointer-events-none" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search borrower, phone, group..."
              className="w-full pl-9 pr-3 py-1.5 bg-white border border-slate-300 rounded-xl text-xs font-medium focus:outline-none focus:border-amber-600 shadow-xs"
            />
          </div>
        </div>
      </div>

      {/* KPI Overdue & Bad Debts Summary Cards with Frosted Glass Effect */}
      {isLoading ? (
        <GlassStatCardSkeleton count={4} />
      ) : (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <div className="glass-card p-4 rounded-2xl">
            <p className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">Total Actual Pending</p>
            <p className="text-xl font-black text-rose-600 mt-1">₹{Number(summary.totalActualPending || 0).toLocaleString('en-IN')}</p>
            <p className="text-[10px] text-slate-400 mt-0.5">Calculated system outstanding</p>
          </div>
          <div className="glass-card p-4 rounded-2xl">
            <p className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">Total Savings</p>
            <p className="text-xl font-black text-emerald-600 mt-1">₹{Number(summary.totalSavings || 0).toLocaleString('en-IN')}</p>
            <p className="text-[10px] text-slate-400 mt-0.5">Held security deposits</p>
          </div>
          <div className="glass-card p-4 rounded-2xl">
            <p className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">Net Balance Pending</p>
            <p className="text-xl font-black text-amber-800 mt-1">₹{Number(summary.totalBalancePending || 0).toLocaleString('en-IN')}</p>
            <p className="text-[10px] text-slate-400 mt-0.5">Actual minus savings</p>
          </div>
          <div className="glass-card p-4 rounded-2xl">
            <p className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">
              {statusFilter === 'BAD_DEBT'
                ? 'Bad Debts Accounts'
                : statusFilter === 'LIVE_OD'
                ? 'Live OD Accounts'
                : statusFilter === 'CLOSED_OD'
                ? 'Closed OD Accounts'
                : 'Overdue & Bad Debts'}
            </p>
            <p className={`text-xl font-black mt-1 ${statusFilter === 'BAD_DEBT' ? 'text-purple-700' : 'text-amber-600'}`}>
              {statusFilter === 'BAD_DEBT'
                ? (summary.totalBadDebtsCount || 0)
                : statusFilter === 'LIVE_OD'
                ? (summary.totalLiveOdCount ?? 0)
                : statusFilter === 'CLOSED_OD'
                ? (summary.totalClosedOdCount ?? 0)
                : (summary.totalRecords || 0)}
            </p>
            <p className="text-[10px] text-slate-400 mt-0.5">
              {statusFilter === 'BAD_DEBT'
                ? 'Unrecoverable / non-accruing'
                : statusFilter === 'LIVE_OD'
                ? 'Last installment date not crossed'
                : statusFilter === 'CLOSED_OD'
                ? 'Last installment date crossed'
                : `${summary.totalLiveOdCount || 0} Live OD • ${summary.totalClosedOdCount || 0} Closed OD • ${summary.totalBadDebtsCount || 0} Bad Debts`}
            </p>
          </div>
        </div>
      )}

      {/* Overdue Table */}
      <div className="glass-card rounded-2xl overflow-hidden">
        <div className="w-full">
          <table className="w-full text-left text-[11px]">
            <thead className="bg-[#f6f0e4] text-amber-950 font-bold uppercase tracking-wide border-b border-[#ded3be]">
              <tr>
                <th className="pl-3 pr-2 py-2.5 cursor-pointer select-none" onClick={() => handleSort('customerName')}>
                  <div className="flex items-center gap-1">
                    <span>Customer</span>
                    {sortCol === 'customerName' ? (
                      sortDir === 'asc' ? <ArrowUp className="w-3 h-3 text-amber-700" /> : <ArrowDown className="w-3 h-3 text-amber-700" />
                    ) : (
                      <ArrowUpDown className="w-3 h-3 opacity-30 hover:opacity-100" />
                    )}
                  </div>
                </th>
                <th className="px-2 py-2.5 cursor-pointer select-none" onClick={() => handleSort('groupName')}>
                  <div className="flex items-center gap-1">
                    <span>Group / Route</span>
                    {sortCol === 'groupName' ? (
                      sortDir === 'asc' ? <ArrowUp className="w-3 h-3 text-amber-700" /> : <ArrowDown className="w-3 h-3 text-amber-700" />
                    ) : (
                      <ArrowUpDown className="w-3 h-3 opacity-30 hover:opacity-100" />
                    )}
                  </div>
                </th>
                <th className="px-2 py-2.5 cursor-pointer select-none" onClick={() => handleSort('customerPhone')}>
                  <div className="flex items-center gap-1">
                    <span>Phone Numbers</span>
                    {sortCol === 'customerPhone' ? (
                      sortDir === 'asc' ? <ArrowUp className="w-3 h-3 text-amber-700" /> : <ArrowDown className="w-3 h-3 text-amber-700" />
                    ) : (
                      <ArrowUpDown className="w-3 h-3 opacity-30 hover:opacity-100" />
                    )}
                  </div>
                </th>
                <th className="px-2 py-2.5 cursor-pointer select-none" onClick={() => handleSort('status')}>
                  <div className="flex items-center gap-1">
                    <span>Status</span>
                    {sortCol === 'status' ? (
                      sortDir === 'asc' ? <ArrowUp className="w-3 h-3 text-amber-700" /> : <ArrowDown className="w-3 h-3 text-amber-700" />
                    ) : (
                      <ArrowUpDown className="w-3 h-3 opacity-30 hover:opacity-100" />
                    )}
                  </div>
                </th>
                <th className="px-2 py-2.5 cursor-pointer select-none whitespace-nowrap" onClick={() => handleSort('overdueWeeks')}>
                  <div className="flex items-center gap-1">
                    <span>Period</span>
                    {sortCol === 'overdueWeeks' ? (
                      sortDir === 'asc' ? <ArrowUp className="w-3 h-3 text-amber-700" /> : <ArrowDown className="w-3 h-3 text-amber-700" />
                    ) : (
                      <ArrowUpDown className="w-3 h-3 opacity-30 hover:opacity-100" />
                    )}
                  </div>
                </th>
                <th className="px-2 py-2.5 cursor-pointer select-none" onClick={() => handleSort('actualPending')}>
                  <div className="flex items-center gap-1">
                    <span>Actual Pending</span>
                    {sortCol === 'actualPending' ? (
                      sortDir === 'asc' ? <ArrowUp className="w-3 h-3 text-amber-700" /> : <ArrowDown className="w-3 h-3 text-amber-700" />
                    ) : (
                      <ArrowUpDown className="w-3 h-3 opacity-30 hover:opacity-100" />
                    )}
                  </div>
                </th>
                <th className="px-2 py-2.5 cursor-pointer select-none" onClick={() => handleSort('totalSavings')}>
                  <div className="flex items-center gap-1">
                    <span>Savings</span>
                    {sortCol === 'totalSavings' ? (
                      sortDir === 'asc' ? <ArrowUp className="w-3 h-3 text-amber-700" /> : <ArrowDown className="w-3 h-3 text-amber-700" />
                    ) : (
                      <ArrowUpDown className="w-3 h-3 opacity-30 hover:opacity-100" />
                    )}
                  </div>
                </th>
                <th className="px-2 py-2.5 cursor-pointer select-none" onClick={() => handleSort('balancePending')}>
                  <div className="flex items-center gap-1">
                    <span>Balance Pending</span>
                    {sortCol === 'balancePending' ? (
                      sortDir === 'asc' ? <ArrowUp className="w-3 h-3 text-amber-700" /> : <ArrowDown className="w-3 h-3 text-amber-700" />
                    ) : (
                      <ArrowUpDown className="w-3 h-3 opacity-30 hover:opacity-100" />
                    )}
                  </div>
                </th>
                <th className="px-2 py-2.5 cursor-pointer select-none" onClick={() => handleSort('staffName')}>
                  <div className="flex items-center gap-1">
                    <span>Staff</span>
                    {sortCol === 'staffName' ? (
                      sortDir === 'asc' ? <ArrowUp className="w-3 h-3 text-amber-700" /> : <ArrowDown className="w-3 h-3 text-amber-700" />
                    ) : (
                      <ArrowUpDown className="w-3 h-3 opacity-30 hover:opacity-100" />
                    )}
                  </div>
                </th>
                <th className="px-2 py-2.5 cursor-pointer select-none" onClick={() => handleSort('remarks')}>
                  <div className="flex items-center gap-1">
                    <span>Remarks / Action</span>
                    {sortCol === 'remarks' ? (
                      sortDir === 'asc' ? <ArrowUp className="w-3 h-3 text-amber-700" /> : <ArrowDown className="w-3 h-3 text-amber-700" />
                    ) : (
                      <ArrowUpDown className="w-3 h-3 opacity-30 hover:opacity-100" />
                    )}
                  </div>
                </th>
                <th className="pl-2 pr-3 py-2.5 text-right">Update</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#ece3d4]">
              {isLoading ? (
                <GlassPendingTableSkeleton />
              ) : renderedFollowUps.length > 0 ? (
                renderedFollowUps.map((f: any) => (
                  <tr key={f._id} className="hover:bg-slate-50/80 transition">
                    <td className="pl-3 pr-2 py-2.5 font-semibold text-slate-900">{f.customerName}</td>
                    <td className="px-2 py-2.5 text-slate-700 font-medium">
                      <span className="block leading-tight">{f.groupName}</span>
                      <span className="block text-[10px] text-slate-400 uppercase font-bold">{f.collectionDay}</span>
                    </td>
                    <td className="px-2 py-2.5 font-mono">
                      <div className="flex flex-col gap-1">
                        {f.customerPhone && f.customerPhone !== '-' && f.customerPhone !== 'No phone' ? (
                          <a
                            href={`tel:${f.customerPhone.replace(/[^0-9+]/g, '')}`}
                            className="inline-flex items-center gap-1 px-1.5 py-0.5 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 font-bold rounded-md border border-emerald-200 text-[11px] transition cursor-pointer w-fit whitespace-nowrap"
                            title={`Click to call ${f.customerName} (${f.customerPhone})`}
                          >
                            <Phone className="w-2.5 h-2.5 text-emerald-600 shrink-0" />
                            <span>{f.customerPhone}</span>
                          </a>
                        ) : (
                          <span className="text-slate-400 italic text-[10px]">No phone</span>
                        )}
                        {f.nomineePhone && f.nomineePhone !== '-' ? (
                          <a
                            href={`tel:${f.nomineePhone.replace(/[^0-9+]/g, '')}`}
                            className="inline-flex items-center gap-1 px-1 py-0.5 hover:bg-emerald-50 text-slate-600 hover:text-emerald-700 rounded transition cursor-pointer text-[10px] w-fit whitespace-nowrap"
                            title={`Click to call nominee (${f.nomineePhone})`}
                          >
                            <span className="font-bold text-slate-500">N:</span>
                            <span>{f.nomineePhone}</span>
                          </a>
                        ) : (
                          <span className="text-[10px] text-slate-400">N: -</span>
                        )}
                      </div>
                    </td>
                    <td className="px-2 py-2.5 whitespace-nowrap">
                      {f.status === 'BAD_DEBT' ? (
                        <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-black bg-purple-100 text-purple-900 border border-purple-300">
                          BAD DEBT
                        </span>
                      ) : f.status === 'CLOSED_OD' ? (
                        <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-black bg-rose-100 text-rose-800 border border-rose-300" title="Last installment date crossed">
                          CLOSED OD
                        </span>
                      ) : f.status === 'LIVE_OD' ? (
                        <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-black bg-amber-100 text-amber-900 border border-amber-300" title="Last installment date not crossed">
                          LIVE OD
                        </span>
                      ) : f.status === 'PARTIAL' ? (
                        <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-100 text-amber-900 border border-amber-300">
                          PARTIAL
                        </span>
                      ) : (
                        <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-black bg-amber-100 text-amber-900 border border-amber-300" title="Last installment date not crossed">
                          LIVE OD
                        </span>
                      )}
                    </td>
                    <td className="px-2 py-2.5 font-mono font-bold whitespace-nowrap">
                      <span
                        className={`px-1.5 py-0.5 rounded text-[11px] ${f.status === 'BAD_DEBT' ? 'bg-purple-50 text-purple-900' : 'bg-rose-100 text-rose-800'}`}
                        title={`${f.overdueWeeks || 0} ${isMonthlyLoan(f) ? 'Months' : 'Weeks'} Overdue`}
                      >
                        {f.overdueWeeks || 0} {isMonthlyLoan(f) ? 'M' : 'W'}
                      </span>
                    </td>
                    <td className="px-2 py-2.5 font-bold text-rose-600 text-xs whitespace-nowrap">₹{f.actualPending?.toLocaleString('en-IN')}</td>
                    <td className="px-2 py-2.5 font-semibold text-emerald-700 text-xs whitespace-nowrap">₹{(f.totalSavings || 0).toLocaleString('en-IN')}</td>
                    <td className="px-2 py-2.5 font-bold text-xs whitespace-nowrap">
                      {f.balancePending > 0 ? (
                        <span className="text-amber-900">₹{f.balancePending.toLocaleString('en-IN')}</span>
                      ) : (
                        <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[11px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">
                          ₹0 (Covered)
                        </span>
                      )}
                    </td>
                    <td className="px-2 py-2.5 text-slate-700 font-medium">{f.staffName || 'Staff'}</td>
                    <td className="px-2 py-2.5 text-slate-600 italic max-w-[160px] whitespace-normal break-words">{f.remarks || 'No notes'}</td>
                    <td className="pl-2 pr-3 py-2.5 text-right whitespace-nowrap">
                      {!(pageCanEdit && getPageCapabilities(user, 'pending', extractBranchId(f.branchId) || selectedBranchId).canEdit) ? (
                        <span className="text-stone-400 font-mono text-[10px]">Read-Only</span>
                      ) : (
                        <button
                          onClick={() => handleOpenFollowUp(f)}
                          className="inline-flex items-center gap-1 px-2 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-[11px] font-semibold transition cursor-pointer"
                        >
                          <MessageSquare className="w-3 h-3" />
                          <span>Action</span>
                        </button>
                      )}
                    </td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td colSpan={11} className="text-center py-10 text-slate-400">
                    No {statusFilter === 'BAD_DEBT' ? 'bad debt' : statusFilter === 'LIVE_OD' ? 'Live OD' : statusFilter === 'CLOSED_OD' ? 'Closed OD' : 'overdue or bad debt'} collection accounts found
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination Footer (matching Customers.tsx) */}
        <div className="px-4 py-3 bg-[#fbf7f0] border-t border-[#ded3be] flex flex-col sm:flex-row items-center justify-between gap-3 text-xs">
          <div className="text-stone-600 font-medium">
            Showing{' '}
            <span className="font-bold text-stone-900">
              {totalCount === 0 ? 0 : startIndex + 1}
            </span>
            {' '}–{' '}
            <span className="font-bold text-stone-900">
              {endIndex}
            </span>
            {' '}of{' '}
            <span className="font-bold text-amber-900">{totalCount}</span> {statusFilter === 'BAD_DEBT' ? 'Bad Debts Accounts' : 'Overdue Accounts'}
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setCurrentPage(1)}
              disabled={currentPage <= 1}
              className="p-1.5 rounded-lg border border-[#ded3be] bg-white text-stone-700 hover:bg-stone-50 disabled:opacity-40 disabled:cursor-not-allowed transition cursor-pointer"
              title="First Page"
            >
              <ChevronsLeft className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => setCurrentPage(p => Math.max(1, p - 1))}
              disabled={currentPage <= 1}
              className="p-1.5 rounded-lg border border-[#ded3be] bg-white text-stone-700 hover:bg-stone-50 disabled:opacity-40 disabled:cursor-not-allowed transition cursor-pointer"
              title="Previous Page"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>

            <div className="px-3 py-1 bg-white border border-[#ded3be] rounded-lg font-bold text-stone-900 text-xs">
              Page {currentPage} of {Math.max(1, totalPages)}
            </div>

            <button
              type="button"
              onClick={() => setCurrentPage(p => Math.min(totalPages, p + 1))}
              disabled={currentPage >= totalPages}
              className="p-1.5 rounded-lg border border-[#ded3be] bg-white text-stone-700 hover:bg-stone-50 disabled:opacity-40 disabled:cursor-not-allowed transition cursor-pointer"
              title="Next Page"
            >
              <ChevronRight className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => setCurrentPage(totalPages)}
              disabled={currentPage >= totalPages}
              className="p-1.5 rounded-lg border border-[#ded3be] bg-white text-stone-700 hover:bg-stone-50 disabled:opacity-40 disabled:cursor-not-allowed transition cursor-pointer"
              title="Last Page"
            >
              <ChevronsRight className="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>

      {/* Log Action Modal */}
      {selectedFollowUp && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 space-y-4 shadow-xl border border-slate-200">
            <h3 className="text-lg font-bold text-slate-900 flex items-center gap-2">
              <MessageSquare className="w-5 h-5 text-amber-600" />
              <span>Record Follow-Up & Action</span>
            </h3>

            <div className="bg-slate-50 p-3 rounded-xl border border-slate-200 text-xs space-y-1.5">
              <div className="flex justify-between items-center">
                <span>Borrower: <strong className="text-slate-900">{selectedFollowUp.customerName}</strong></span>
                <span className="font-mono text-[11px] text-slate-500">{selectedFollowUp.loanNumber}</span>
              </div>
              <div className="flex justify-between items-center">
                <span>Group: <strong className="text-slate-800">{selectedFollowUp.groupName}</strong> ({selectedFollowUp.collectionDay})</span>
                <span>Staff: <strong className="text-slate-700">{selectedFollowUp.staffName}</strong></span>
              </div>
              <div className="grid grid-cols-3 gap-2 pt-1.5 border-t border-slate-200 font-bold">
                <div>
                  <span className="block text-[10px] text-slate-500 uppercase">Actual Pending</span>
                  <span className="text-rose-600 text-sm font-black">₹{(selectedFollowUp.actualPending || 0).toLocaleString('en-IN')}</span>
                </div>
                <div>
                  <span className="block text-[10px] text-slate-500 uppercase">Savings Held</span>
                  <span className="text-emerald-700 text-sm font-black">₹{(selectedFollowUp.totalSavings || 0).toLocaleString('en-IN')}</span>
                </div>
                <div>
                  <span className="block text-[10px] text-slate-500 uppercase">Balance Pending</span>
                  {selectedFollowUp.balancePending > 0 ? (
                    <span className="text-amber-900 text-sm font-black">₹{selectedFollowUp.balancePending.toLocaleString('en-IN')}</span>
                  ) : (
                    <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">
                      ₹0 (Covered)
                    </span>
                  )}
                </div>
              </div>
            </div>

            {followUpError && (
              <div className="p-2.5 bg-rose-50 border border-rose-200 rounded-lg text-rose-800 text-xs font-semibold">
                {followUpError}
              </div>
            )}

            <form onSubmit={handleFollowUpSubmit} className="space-y-3.5 text-xs">
              {/* How Much Paid Now */}
              <div>
                <label className="block font-bold text-slate-700 mb-1">
                  How Much Paid Now? (₹)
                  <span className="text-slate-400 font-normal ml-1">(Optional - records collection immediately)</span>
                </label>
                <div className="relative">
                  <span className="absolute left-3 top-2 text-slate-400 font-bold">₹</span>
                  <input
                    type="number"
                    min="0"
                    max={selectedFollowUp.actualPending}
                    value={amountPaidNow}
                    onChange={(e) => handleAmountPaidChange(e.target.value)}
                    placeholder={`Max ₹${selectedFollowUp.actualPending}`}
                    className="w-full pl-7 pr-3 py-2 bg-white border border-slate-300 rounded-lg font-bold text-slate-900 text-sm focus:outline-none focus:border-amber-600 shadow-2xs"
                  />
                </div>
                {parseFloat(amountPaidNow) > 0 && (
                  <p className="text-[11px] text-emerald-700 font-semibold mt-1">
                    ✓ ₹{parseFloat(amountPaidNow).toLocaleString('en-IN')} will be credited to today's cashbook and reduce loan pending.
                  </p>
                )}
              </div>

              {/* Next Action Date & Status */}
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 mb-1">Next Action Date</label>
                  <input
                    type="date"
                    value={nextDate}
                    onChange={(e) => setNextDate(e.target.value)}
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg font-medium focus:outline-none focus:border-amber-600"
                  />
                </div>
                <div>
                  <label className="block font-bold text-slate-700 mb-1">Status</label>
                  <select
                    value={actionStatus}
                    onChange={(e) => setActionStatus(e.target.value as any)}
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg font-bold focus:outline-none focus:border-amber-600"
                  >
                    <option value="LIVE_OD">Live OD (Promise to Pay)</option>
                    <option value="CLOSED_OD">Closed OD (Post-Maturity)</option>
                    <option value="PARTIAL">Partial (Part Paid)</option>
                    <option value="RESOLVED">Resolved (Collected / Settled)</option>
                    <option value="BAD_DEBT">Bad Debts (Uncollectible)</option>
                  </select>
                </div>
              </div>

              {actionStatus === 'BAD_DEBT' && (
                <div className="p-2.5 bg-purple-50 border border-purple-200 rounded-lg text-purple-900 text-[11px] font-medium leading-relaxed">
                  ⚠️ <strong>Move to Bad Debts</strong>: This borrower's loan and all remaining installments will be classified as Bad Debts. They will remain visible at the end of the daily collection route for recovery.
                </div>
              )}

              {/* Follow-Up Remarks */}
              <div>
                <label className="block font-bold text-slate-700 mb-1">Follow-Up Remarks *</label>
                <textarea
                  rows={3}
                  required
                  value={remarks}
                  onChange={(e) => setRemarks(e.target.value)}
                  placeholder="e.g. Visited borrower, promised payment on next route..."
                  className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg font-medium focus:outline-none focus:border-amber-600"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setSelectedFollowUp(null)}
                  className="px-4 py-2 border border-slate-200 rounded-lg font-semibold text-slate-600 hover:bg-slate-50 transition cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={followUpMutation.isPending}
                  className="px-4 py-2 bg-gradient-to-r from-amber-700 to-amber-600 hover:from-amber-600 hover:to-amber-500 text-white rounded-lg font-bold shadow-xs transition cursor-pointer disabled:opacity-50"
                >
                  {followUpMutation.isPending ? 'Saving...' : 'Save Follow-Up'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};

