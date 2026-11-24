import React, { useState, useEffect, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { 
  Calendar, 
  CheckCircle2, 
  Search, 
  HandCoins, 
  Coins, 
  AlertCircle, 
  Clock, 
  User, 
  Phone, 
  ArrowRight, 
  TrendingUp, 
  FolderTree, 
  Filter, 
  Users, 
  ChevronDown, 
  ChevronUp, 
  Building2, 
  CalendarDays, 
  Target, 
  ArrowUpRight, 
  Eye, 
  EyeOff, 
  Wallet, 
  Save, 
  X,
  Edit3,
  SlidersHorizontal,
  RotateCcw,
  FastForward,
  Undo2
} from 'lucide-react';
import { api } from '../services/api';
import { useBranch } from '../context/BranchContext';
import { useAuth } from '../context/AuthContext';

const DAYS = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'];

const getTodayWeekday = (): string => {
  const dayNames = ['SUNDAY', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY'];
  const todayName = dayNames[new Date().getDay()];
  if (DAYS.includes(todayName)) {
    return todayName;
  }
  return 'MONDAY';
};

const getTodayDateString = () => {
  const d = new Date();
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

export const Collections: React.FC = () => {
  const { selectedBranchId } = useBranch();
  const { user, isAdmin, isManager } = useAuth();
  const isManagerOrAdmin = isAdmin || isManager;
  const queryClient = useQueryClient();

  const todayWeekday = getTodayWeekday();
  const [searchParams] = useSearchParams();
  const urlDate = searchParams.get('date');

  const getDayNameFromDate = (dateStr: string): string => {
    const dayNames = ['SUNDAY', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY'];
    const parts = dateStr.split('-');
    if (parts.length === 3) {
      const d = new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10));
      return dayNames[d.getDay()] || 'MONDAY';
    }
    return 'MONDAY';
  };

  const initialRouteDate = urlDate && /^\d{4}-\d{2}-\d{2}$/.test(urlDate) ? urlDate : getTodayDateString();
  const initialDay = urlDate && /^\d{4}-\d{2}-\d{2}$/.test(urlDate) ? getDayNameFromDate(urlDate) : todayWeekday;

  // selectedDate & selectedDay control which weekday and route is currently viewed
  const [selectedDay, setSelectedDay] = useState<string>(initialDay);
  const [selectedDate, setSelectedDate] = useState<string>(initialRouteDate);

  // entryCollectionDate & modalCollectionDate control recording of collections - ALWAYS default to today
  const [entryCollectionDate, setEntryCollectionDate] = useState<string>(getTodayDateString());
  const [modalCollectionDate, setModalCollectionDate] = useState<string>(getTodayDateString());

  useEffect(() => {
    if (urlDate && /^\d{4}-\d{2}-\d{2}$/.test(urlDate)) {
      setSelectedDate(urlDate);
      setSelectedDay(getDayNameFromDate(urlDate));
      // Route date updated for viewing; collection recording date remains today
    }
  }, [urlDate]);

  // Helper to synchronize date when day of the week is changed
  const getDateForDayInSameWeek = (currentDateStr: string, targetDayName: string): string => {
    const dayIndexMap: Record<string, number> = {
      'SUNDAY': 0,
      'MONDAY': 1,
      'TUESDAY': 2,
      'WEDNESDAY': 3,
      'THURSDAY': 4,
      'FRIDAY': 5,
      'SATURDAY': 6
    };
    const targetDayIdx = dayIndexMap[targetDayName.toUpperCase()];
    if (targetDayIdx === undefined) return currentDateStr;

    const parts = currentDateStr.split('-');
    const d = new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10));
    
    // Calculate Monday as the start of the week (ISO week: Monday=1 ... Sunday=7)
    const currentDayIdx = d.getDay();
    const currentIsoDay = currentDayIdx === 0 ? 7 : currentDayIdx;
    const targetIsoDay = targetDayIdx === 0 ? 7 : targetDayIdx;
    
    const diffDays = targetIsoDay - currentIsoDay;
    d.setDate(d.getDate() + diffDays);
    
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  };

  const handleDaySelect = (day: string) => {
    setSelectedDay(day);
    if (day !== 'WEEKLY') {
      const newDate = getDateForDayInSameWeek(selectedDate, day);
      setSelectedDate(newDate);
      setDenomDate(newDate);
    }
  };
  const [selectedStaffId, setSelectedStaffId] = useState<string>('ALL');
  const [search, setSearch] = useState('');
  const [payingLoanIds, setPayingLoanIds] = useState<Record<string, boolean>>({});
  const [payingGroupId, setPayingGroupId] = useState<string | null>(null);
  const [showCompletedGroups, setShowCompletedGroups] = useState<boolean>(false);

  // Optimistic tracking for instant zero-latency updates without waiting for server refetch
  const [optimisticPaidLoans, setOptimisticPaidLoans] = useState<Record<string, { amount: number; time: number }>>({});

  // Action Modal State (Current Collection, Advance Due, Payment Reversal)
  const [isActionModalOpen, setIsActionModalOpen] = useState(false);
  const [actionMember, setActionMember] = useState<any | null>(null);
  const [actionTab, setActionTab] = useState<'COLLECT' | 'ADVANCE' | 'REVERSE'>('COLLECT');
  const [actionAmount, setActionAmount] = useState('');
  const [reversalReason, setReversalReason] = useState('');
  const [paymentMethod, setPaymentMethod] = useState<'CASH' | 'UPI' | 'BANK_TRANSFER'>('CASH');
  const [remarks, setRemarks] = useState('');

  const isCollectionStaff = user?.role === 'COLLECTION_STAFF';

  // Staff Denominations Handover Modal State
  const [isStaffDenomModalOpen, setIsStaffDenomModalOpen] = useState(false);
  const [modalStaffTab, setModalStaffTab] = useState<string>('ALL');
  const [denomDate, setDenomDate] = useState<string>(getTodayDateString());

  // Staff List Query (Enabled for all roles to discover branch collection staff)
  const { data: staffListData } = useQuery({
    queryKey: ['staffList', selectedBranchId],
    queryFn: () => api.getStaffList({ branchId: selectedBranchId }),
  });
  const staffList = staffListData?.staff || [];

  // Denominations Query for Handover Modal (syncs with denomDate / selectedDate)
  const { data: denomData } = useQuery({
    queryKey: ['denominations', selectedBranchId, denomDate],
    queryFn: () => api.getDenominations({ branchId: selectedBranchId, date: denomDate }),
    enabled: isStaffDenomModalOpen
  });

  // Dynamic Staff Handover Form State: Map of staffKey (uppercase trimmed name) -> counts
  interface StaffDenomForm {
    notes500: number;
    notes200: number;
    notes100: number;
    notes50: number;
    notes20: number;
    notes10: number;
    coins: number;
    sbAcc: number;
    caAcc: number;
  }

  const emptyStaffForm: StaffDenomForm = {
    notes500: 0,
    notes200: 0,
    notes100: 0,
    notes50: 0,
    notes20: 0,
    notes10: 0,
    coins: 0,
    sbAcc: 0,
    caAcc: 0
  };

  const calcStaffTotal = (form?: StaffDenomForm) => {
    if (!form) return 0;
    return (
      (form.notes500 * 500) +
      (form.notes200 * 200) +
      (form.notes100 * 100) +
      (form.notes50 * 50) +
      (form.notes20 * 20) +
      (form.notes10 * 10) +
      (form.coins || 0) +
      (form.sbAcc || 0) +
      (form.caAcc || 0)
    );
  };

  const [staffDenomForms, setStaffDenomForms] = useState<Record<string, StaffDenomForm>>({});

  // Helper to match staff names without creating duplicate entries
  const findStaffMatch = (rawName: string, candidates: Array<{ id?: string; name: string }>) => {
    const rawClean = (rawName || '').toUpperCase().trim();
    if (!rawClean) return null;
    return candidates.find(candidate => {
      const cClean = candidate.name.toUpperCase().trim();
      if (cClean === rawClean) return true;
      const cParts = cClean.split(/\s+/);
      const rParts = rawClean.split(/\s+/);
      if (cParts.some(p => p === rawClean) || rParts.some(p => p === cClean)) return true;
      if (cClean.includes(rawClean) || rawClean.includes(cClean)) return true;
      return false;
    });
  };

  // Compute active collection staff dynamically for this branch without duplicates
  const activeStaffList = useMemo(() => {
    const list: Array<{ id?: string; name: string }> = [];

    // 1. Staff from branch user database (source of truth)
    staffList.forEach((s: any) => {
      if (s.name && !list.some(item => item.name.toUpperCase().trim() === s.name.toUpperCase().trim())) {
        list.push({ id: s._id, name: s.name });
      }
    });

    // 2. Staff from saved denomination records if any (only add if not matched to existing staff!)
    if (denomData?.denomination?.staffDenominations) {
      denomData.denomination.staffDenominations.forEach((s: any) => {
        if (s.staffName) {
          const match = findStaffMatch(s.staffName, list);
          if (!match) {
            list.push({ name: s.staffName });
          }
        }
      });
    }

    // 3. Logged-in collection staff if not in list
    if (isCollectionStaff && user?.name) {
      const match = findStaffMatch(user.name, list);
      if (!match) {
        list.push({ id: user.id || user._id, name: user.name });
      }
    }

    // 4. Fallback defaults if no staff records exist yet
    if (list.length === 0) {
      list.push({ name: 'Vignesh P' });
      list.push({ name: 'Chandra Sekar' });
    }

    return list;
  }, [staffList, denomData, isCollectionStaff, user]);

  // Populate dynamic forms from fetched denomination records
  useEffect(() => {
    if (denomData?.denomination?.staffDenominations && denomData.denomination.staffDenominations.length > 0) {
      const nextForms: Record<string, StaffDenomForm> = {};
      denomData.denomination.staffDenominations.forEach((s: any) => {
        const match = findStaffMatch(s.staffName, activeStaffList);
        const targetKey = match ? match.name.toUpperCase().trim() : s.staffName?.toUpperCase().trim();
        if (targetKey) {
          const hasVals = (s.notes500 || s.notes200 || s.notes100 || s.notes50 || s.notes20 || s.notes10 || s.sbAcc || s.caAcc);
          const existing = nextForms[targetKey];
          if (!existing || hasVals) {
            nextForms[targetKey] = {
              notes500: s.notes500 || 0,
              notes200: s.notes200 || 0,
              notes100: s.notes100 || 0,
              notes50: s.notes50 || 0,
              notes20: s.notes20 || 0,
              notes10: s.notes10 || 0,
              coins: s.coins || 0,
              sbAcc: s.sbAcc || 0,
              caAcc: s.caAcc || 0
            };
          }
        }
      });
      setStaffDenomForms(prev => ({ ...prev, ...nextForms }));
    }
  }, [denomData, activeStaffList]);

  const handleOpenStaffDenomModal = () => {
    if (isCollectionStaff) {
      const myStaffObj = activeStaffList.find((s: any) => 
        s.name.toUpperCase().trim() === user?.name?.toUpperCase().trim() ||
        (user?.name && s.name.toUpperCase().includes(user.name.toUpperCase().trim())) ||
        (s.id && (s.id === user?.id || s.id === user?._id))
      );
      setModalStaffTab(myStaffObj?.name?.toUpperCase().trim() || activeStaffList[0]?.name?.toUpperCase().trim() || 'ALL');
    } else if (selectedStaffId !== 'ALL') {
      const selectedStaffObj = staffList.find((s: any) => s._id === selectedStaffId);
      const stKey = selectedStaffObj?.name?.toUpperCase().trim();
      if (stKey && activeStaffList.some((s: any) => s.name.toUpperCase().trim() === stKey)) {
        setModalStaffTab(stKey);
      } else {
        setModalStaffTab('ALL');
      }
    } else {
      setModalStaffTab('ALL');
    }
    setDenomDate(selectedDate);
    setIsStaffDenomModalOpen(true);
  };

  const handleUpdateStaffField = (staffKey: string, field: keyof StaffDenomForm, value: number) => {
    setStaffDenomForms(prev => ({
      ...prev,
      [staffKey]: {
        ...(prev[staffKey] || emptyStaffForm),
        [field]: value
      }
    }));
  };

  const grandCombinedTotal = useMemo(() => {
    return activeStaffList.reduce((sum: number, s: any) => {
      const key = s.name.toUpperCase().trim();
      return sum + calcStaffTotal(staffDenomForms[key]);
    }, 0);
  }, [activeStaffList, staffDenomForms]);

  const saveDenomMutation = useMutation({
    mutationFn: (payload: any) => api.saveDenominations(payload),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['denominations'] });
      queryClient.invalidateQueries({ queryKey: ['dailyLedger'] });
      queryClient.invalidateQueries({ queryKey: ['dailySheet'] });
      queryClient.invalidateQueries({ queryKey: ['weeklySheet'] });
      alert('Staff denomination handover tally successfully saved.');
      setIsStaffDenomModalOpen(false);
    },
    onError: (err: any) => {
      alert(err.message || 'Failed to save staff denominations');
    }
  });

  const handleSaveStaffDenominations = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    let payloadStaffDenoms: any[] = [];
    if (modalStaffTab !== 'ALL') {
      const targetStaff = activeStaffList.find((s: any) => s.name.toUpperCase().trim() === modalStaffTab);
      const form = staffDenomForms[modalStaffTab] || emptyStaffForm;
      payloadStaffDenoms = [{
        staffName: targetStaff?.name || modalStaffTab,
        ...form,
        total: calcStaffTotal(form)
      }];
    } else {
      payloadStaffDenoms = activeStaffList.map((s: any) => {
        const key = s.name.toUpperCase().trim();
        const form = staffDenomForms[key] || emptyStaffForm;
        return {
          staffName: s.name,
          ...form,
          total: calcStaffTotal(form)
        };
      });
    }

    saveDenomMutation.mutate({
      branchId: selectedBranchId,
      date: denomDate,
      staffDenominations: payloadStaffDenoms
    });
  };

  // Daily Sheet Query (dynamically filtered by selected staff and selected date)
  const { data: dailySheetData, isLoading: isDailyLoading } = useQuery({
    queryKey: ['dailySheet', selectedBranchId, selectedDay, selectedStaffId, selectedDate],
    queryFn: () => api.getDailySheet({ 
      branchId: selectedBranchId, 
      weekday: selectedDay,
      staffId: selectedStaffId !== 'ALL' ? selectedStaffId : undefined,
      date: selectedDate
    }),
    enabled: selectedDay !== 'WEEKLY'
  });

  // Weekly Sheet Query (Manager & Admin - dynamically filtered by selected staff and selected date)
  const { data: weeklySheetData, isLoading: isWeeklyLoading } = useQuery({
    queryKey: ['weeklySheet', selectedBranchId, selectedStaffId, selectedDate],
    queryFn: () => api.getWeeklySheet({ 
      branchId: selectedBranchId,
      staffId: selectedStaffId !== 'ALL' ? selectedStaffId : undefined,
      date: selectedDate
    }),
    enabled: isManagerOrAdmin && selectedDay === 'WEEKLY'
  });

  const recordMutation = useMutation({
    mutationFn: (payData: any) => api.recordCollection(payData),
    onSuccess: (_data: any, variables: any) => {
      if (variables?.loanId) {
        setPayingLoanIds(prev => {
          const next = { ...prev };
          delete next[variables.loanId];
          return next;
        });
      }
      queryClient.invalidateQueries({ queryKey: ['dailySheet'] });
      queryClient.invalidateQueries({ queryKey: ['weeklySheet'] });
      queryClient.invalidateQueries({ queryKey: ['staffCollections'] });
      queryClient.invalidateQueries({ queryKey: ['dashboardMetrics'] });
      queryClient.invalidateQueries({ queryKey: ['dashboardCharts'] });
      queryClient.invalidateQueries({ queryKey: ['loans'] });
      queryClient.invalidateQueries({ queryKey: ['dailyLedger'] });
      queryClient.invalidateQueries({ queryKey: ['cashbook'] });
      queryClient.invalidateQueries({ queryKey: ['denominations'] });
      setIsActionModalOpen(false);
      setActionMember(null);
      setActionAmount('');
      setRemarks('');
      setReversalReason('');
    },
    onError: (err: any, variables: any) => {
      if (variables?.loanId) {
        setPayingLoanIds(prev => {
          const next = { ...prev };
          delete next[variables.loanId];
          return next;
        });
        setOptimisticPaidLoans(prev => {
          const next = { ...prev };
          delete next[variables.loanId];
          return next;
        });
      }
      alert(err.message || 'Failed to record collection');
    }
  });

  // Fast 1-click Mark Full Expected Installment as Paid with instant optimistic 0ms UI update
  const handleQuickMarkPaid = (member: any) => {
    if (!member.expectedAmount || member.expectedAmount <= 0) return;
    if (payingLoanIds[member.loanId]) return;

    setPayingLoanIds(prev => ({ ...prev, [member.loanId]: true }));
    setOptimisticPaidLoans(prev => ({
      ...prev,
      [member.loanId]: { amount: member.expectedAmount, time: Date.now() }
    }));
    recordMutation.mutate({
      loanId: member.loanId,
      amount: member.expectedAmount,
      paymentMethod: 'CASH',
      remarks: `Full week ${member.installmentNumber || ''} payment`,
      weekday: selectedDay === 'WEEKLY' ? (member.collectionDay || todayWeekday) : selectedDay,
      installmentId: member.installmentId,
      collectionDate: entryCollectionDate
    });
  };

  // 1-click Mark Whole Group as Paid with instant optimistic 0ms UI update across all members
  const handleMarkWholeGroupPaid = async (item: any) => {
    const unpaidMembers = item.members?.filter((m: any) => {
      const isAlreadyPaid = Boolean(optimisticPaidLoans[m.loanId]) || m.isPaidToday || m.installmentStatus === 'PAID' || !m.installmentNumber || m.expectedAmount <= 0;
      return !isAlreadyPaid;
    }) || [];
    if (unpaidMembers.length === 0) return;

    setPayingGroupId(item.group?._id);
    const newOpts: Record<string, { amount: number; time: number }> = {};
    unpaidMembers.forEach((m: any) => {
      newOpts[m.loanId] = { amount: m.expectedAmount, time: Date.now() };
    });
    setOptimisticPaidLoans(prev => ({ ...prev, ...newOpts }));

    try {
      await api.recordGroupCollection({
        groupId: item.group?._id,
        weekday: selectedDay === 'WEEKLY' ? (item.collectionDay || todayWeekday) : selectedDay,
        paymentMethod: 'CASH',
        collectionDate: entryCollectionDate
      });
      queryClient.invalidateQueries({ queryKey: ['dailySheet'] });
      queryClient.invalidateQueries({ queryKey: ['weeklySheet'] });
      queryClient.invalidateQueries({ queryKey: ['staffCollections'] });
      queryClient.invalidateQueries({ queryKey: ['dashboardMetrics'] });
      queryClient.invalidateQueries({ queryKey: ['loans'] });
      queryClient.invalidateQueries({ queryKey: ['dailyLedger'] });
      queryClient.invalidateQueries({ queryKey: ['cashbook'] });
      queryClient.invalidateQueries({ queryKey: ['denominations'] });
    } catch (err: any) {
      alert(err.message || 'Failed to record group collection');
    } finally {
      setPayingGroupId(null);
    }
  };

  // Reversal Mutation
  const reverseMutation = useMutation({
    mutationFn: ({ paymentId, reason }: { paymentId: string; reason: string }) =>
      api.reversePayment(paymentId, reason),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['dailySheet'] });
      queryClient.invalidateQueries({ queryKey: ['weeklySheet'] });
      queryClient.invalidateQueries({ queryKey: ['staffCollections'] });
      queryClient.invalidateQueries({ queryKey: ['dashboardMetrics'] });
      queryClient.invalidateQueries({ queryKey: ['dashboardCharts'] });
      queryClient.invalidateQueries({ queryKey: ['loans'] });
      queryClient.invalidateQueries({ queryKey: ['dailyLedger'] });
      queryClient.invalidateQueries({ queryKey: ['cashbook'] });
      queryClient.invalidateQueries({ queryKey: ['denominations'] });
      setIsActionModalOpen(false);
      setActionMember(null);
      setReversalReason('');
      alert('Collection reversed successfully. The installment is restored to unpaid.');
    },
    onError: (err: any) => {
      alert(err.message || 'Failed to reverse payment');
    }
  });

  // Open Unified Action Modal (Collect / Advance / Reverse)
  const handleOpenActionModal = (member: any, defaultTab?: 'COLLECT' | 'ADVANCE' | 'REVERSE') => {
    setActionMember(member);
    const isPaid = member.isPaidToday || member.installmentStatus === 'PAID';
    const initialTab = defaultTab || (isPaid ? 'ADVANCE' : 'COLLECT');
    setActionTab(initialTab);

    if (initialTab === 'ADVANCE') {
      const nextInst = member.upcomingInstallments?.[0];
      setActionAmount(String(nextInst?.expectedAmount || member.installmentExpected || '800'));
    } else {
      setActionAmount(String(member.expectedAmount || member.installmentExpected || ''));
    }

    setPaymentMethod('CASH');
    setRemarks('');
    setReversalReason('');
    setModalCollectionDate(entryCollectionDate);
    setIsActionModalOpen(true);
  };

  const handleActionSubmit = (e: React.FormEvent) => {
    e.preventDefault();

    if (actionTab === 'REVERSE') {
      if (!actionMember?.lastPaymentId) {
        alert('No payment recorded on this route date to reverse.');
        return;
      }
      if (!reversalReason.trim()) {
        alert('Please enter a reversal reason.');
        return;
      }
      if (!window.confirm(`Are you sure you want to reverse collection receipt ${actionMember.lastReceiptNumber || ''} (₹${(actionMember.lastPaymentAmount || 0).toLocaleString('en-IN')})?\n\nThis will restore the installment to UNPAID and adjust cashbook records.`)) {
        return;
      }
      reverseMutation.mutate({
        paymentId: actionMember.lastPaymentId,
        reason: reversalReason.trim()
      });
      return;
    }

    const parsedAmt = parseFloat(actionAmount);
    if (!actionMember || isNaN(parsedAmt) || parsedAmt <= 0) return;

    const isAdvance = actionTab === 'ADVANCE';
    const targetInstId = isAdvance
      ? (actionMember.upcomingInstallments?.[0]?._id || actionMember.installmentId)
      : actionMember.installmentId;

    const defaultRemark = isAdvance
      ? `Advance collection (${actionMember.upcomingInstallments?.[0]?.installmentNumber ? `Week ${actionMember.upcomingInstallments[0].installmentNumber}` : 'future'})`
      : (parsedAmt < actionMember.expectedAmount ? 'Partial payment received' : 'Full payment received');

    recordMutation.mutate({
      loanId: actionMember.loanId,
      amount: parsedAmt,
      paymentMethod,
      remarks: remarks || defaultRemark,
      weekday: selectedDay === 'WEEKLY' ? (actionMember.collectionDay || todayWeekday) : selectedDay,
      installmentId: targetInstId,
      collectionDate: modalCollectionDate || entryCollectionDate
    });
  };

  // Live Waterfall Allocation Preview (Principal -> Interest -> Savings)
  const liveWaterfallBreakdown = useMemo(() => {
    if (!actionMember || !actionAmount) return null;
    const amt = parseFloat(actionAmount);
    if (isNaN(amt) || amt <= 0) return null;

    let targetInsts: any[] = [];
    if (actionTab === 'ADVANCE') {
      targetInsts = actionMember.upcomingInstallments || [];
    } else {
      targetInsts = actionMember.upcomingInstallments?.length > 0
        ? actionMember.upcomingInstallments
        : [{
            installmentNumber: actionMember.installmentNumber,
            expectedAmount: actionMember.expectedAmount || actionMember.installmentExpected || 800,
            balanceAmount: actionMember.expectedAmount || actionMember.installmentExpected || 800,
            allocatedPrincipal: actionMember.allocatedPrincipal || Math.round((actionMember.expectedAmount || 800) * 0.75),
            allocatedInterest: actionMember.allocatedInterest || Math.round((actionMember.expectedAmount || 800) * 0.20),
            allocatedSavings: actionMember.allocatedSavings || Math.round((actionMember.expectedAmount || 800) * 0.05)
          }];
    }

    let remaining = amt;
    let totalP = 0;
    let totalI = 0;
    let totalS = 0;
    const weeksSummary: { week: number; amount: number; isFull: boolean }[] = [];

    for (const inst of targetInsts) {
      if (remaining <= 0) break;
      const due = inst.balanceAmount || inst.expectedAmount || 800;
      const alloc = Math.min(remaining, due);

      const capP = inst.allocatedPrincipal || 0;
      const capI = inst.allocatedInterest || 0;
      const capS = inst.allocatedSavings || 0;

      let p = Math.min(alloc, capP);
      let rem = alloc - p;
      let i = Math.min(rem, capI);
      rem -= i;
      let s = Math.min(rem, capS);
      rem -= s;
      if (rem > 0) p += rem;

      totalP += p;
      totalI += i;
      totalS += s;
      remaining -= alloc;

      weeksSummary.push({
        week: inst.installmentNumber,
        amount: alloc,
        isFull: alloc >= due
      });
    }

    if (remaining > 0) {
      totalP += remaining;
    }

    return {
      totalP,
      totalI,
      totalS,
      weeksSummary
    };
  }, [actionMember, actionAmount, actionTab]);

  const handlePromptEditCollectedDate = async (member: any) => {
    const currentIso = member.paidDate ? new Date(member.paidDate).toISOString().split('T')[0] : getTodayDateString();
    const newDateStr = window.prompt(`Edit collected date for ${member.customer?.name || 'Borrower'} (Week ${member.installmentNumber}):\nEnter format: YYYY-MM-DD`, currentIso);
    if (!newDateStr || newDateStr.trim() === currentIso) return;
    
    try {
      await api.updateMasterInstallment(member.installmentId, { paidDate: newDateStr.trim() });
      queryClient.invalidateQueries({ queryKey: ['dailySheet'] });
      queryClient.invalidateQueries({ queryKey: ['weeklySheet'] });
      queryClient.invalidateQueries({ queryKey: ['dashboardMetrics'] });
    } catch (err: any) {
      alert(err.message || 'Failed to update collected date');
    }
  };

  const isWeekly = selectedDay === 'WEEKLY' && isManagerOrAdmin;
  const isLoading = isWeekly ? isWeeklyLoading : isDailyLoading;
  const rawGroups = isWeekly ? (weeklySheetData?.groups || []) : (dailySheetData?.groups || []);

  // Filter groups and members by search term
  const groups = rawGroups
    .map((item: any) => {
      if (!search.trim()) return item;
      const term = search.toLowerCase();
      const matchGroup = item.group?.name?.toLowerCase().includes(term) ||
                         String(item.group?.groupCode).includes(term) ||
                         item.group?.area?.toLowerCase().includes(term) ||
                         item.collectionDay?.toLowerCase().includes(term);

      const matchingMembers = item.members?.filter((m: any) =>
        m.customer?.name?.toLowerCase().includes(term) ||
        m.customer?.phone?.includes(term) ||
        m.loanNumber?.toLowerCase().includes(term)
      );

      if (matchGroup) return item;
      if (matchingMembers && matchingMembers.length > 0) {
        return { ...item, members: matchingMembers };
      }
      return null;
    })
    .filter(Boolean);

  // Helper: check if a group is settled/completed (no active loan installments pending and no collections due today)
  const isGroupCompleted = (item: any) => {
    if (!item.members || item.members.length === 0) return true;
    const hasPendingInstallments = item.members.some((m: any) => 
      (m.expectedAmount > 0) || 
      (m.todayPaid > 0) || 
      (m.installmentNumber && m.installmentStatus !== 'PAID')
    );
    const hasDueOrPaid = (item.expectedTotal > 0) || (item.collectedToday > 0);
    return !hasPendingInstallments && !hasDueOrPaid;
  };

  const totalCompletedGroups = groups.filter(isGroupCompleted).length;
  const totalActiveGroups = groups.length - totalCompletedGroups;
  const displayGroups = showCompletedGroups
    ? [...groups].sort((a: any, b: any) => {
        const aComp = isGroupCompleted(a) ? 1 : 0;
        const bComp = isGroupCompleted(b) ? 1 : 0;
        return bComp - aComp; // Closed groups at top, live groups below when ON
      })
    : groups.filter((g: any) => !isGroupCompleted(g)); // Live groups at top, closed hidden when OFF

  // Overall route statistics
  const totalRouteExpected = isWeekly 
    ? (weeklySheetData?.weeklySummary?.weeklyExpected || 0)
    : rawGroups.reduce((sum: number, g: any) => sum + (g.expectedTotal || 0), 0);

  const totalRouteCollected = isWeekly
    ? (weeklySheetData?.weeklySummary?.weeklyCollected || 0)
    : rawGroups.reduce((sum: number, g: any) => sum + (g.collectedToday || 0), 0);

  // Remaining to be collected for this week's due
  const totalRouteRemaining = isWeekly
    ? (weeklySheetData?.weeklySummary?.weeklyRemaining ?? Math.max(0, totalRouteExpected - totalRouteCollected))
    : Math.max(0, totalRouteExpected - totalRouteCollected);

  const totalRouteMembers = isWeekly
    ? (weeklySheetData?.weeklySummary?.totalMembers || 0)
    : rawGroups.reduce((sum: number, g: any) => sum + (g.members?.length || 0), 0);

  const totalRouteGroups = isWeekly
    ? (weeklySheetData?.weeklySummary?.totalGroups || 0)
    : rawGroups.length;

  const weeklyDays = weeklySheetData?.days || {};

  return (
    <div className="space-y-6">
      {/* Header: Title and Quick Action Controls */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl font-black text-stone-900 tracking-tight">
            Daily Collections & Route Register
          </h2>
          <p className="text-xs text-stone-500 font-medium mt-0.5">
            Organized by collection weekday and consolidated weekly routes. Mark installments as Paid or record partial amounts.
          </p>
        </div>

        {/* Action Buttons: Date Selector, Staff Denominations & Settled Groups Toggle */}
        <div className="flex items-center gap-2 flex-wrap">
          {/* Date Selector for Viewing Collections & Denominations for a Specific Route Schedule Date */}
          <div className="flex items-center bg-white border border-[#ded3be] rounded-xl px-3 py-1.5 shadow-xs gap-2">
            <Calendar className="w-4 h-4 text-amber-700 shrink-0" />
            <span className="text-[10px] font-black uppercase text-stone-500 hidden sm:inline" title="Route viewing date">Route Date:</span>
            <input
              type="date"
              value={selectedDate}
              title="Filter route & scheduled installments by date"
              onChange={(e) => {
                const newDate = e.target.value;
                if (!newDate) return;
                setSelectedDate(newDate);
                setDenomDate(newDate);
                const dayNames = ['SUNDAY', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY'];
                const parts = newDate.split('-');
                const dateObj = new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10));
                const correspondingDay = dayNames[dateObj.getDay()];
                if (selectedDay !== 'WEEKLY') {
                  setSelectedDay(correspondingDay);
                }
              }}
              className="text-xs font-bold text-stone-800 bg-transparent focus:outline-none cursor-pointer"
            />
            {selectedDate !== getTodayDateString() && (
              <button
                type="button"
                onClick={() => {
                  const today = getTodayDateString();
                  setSelectedDate(today);
                  setDenomDate(today);
                  if (selectedDay !== 'WEEKLY') {
                    setSelectedDay(todayWeekday);
                  }
                }}
                className="text-[10px] bg-amber-100 hover:bg-amber-200 text-amber-900 px-1.5 py-0.5 rounded font-black cursor-pointer transition"
                title="Reset to today's date"
              >
                Today
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={handleOpenStaffDenomModal}
            className="px-3.5 py-2 rounded-xl text-xs font-bold transition flex items-center gap-2 cursor-pointer shadow-xs border bg-white text-stone-800 border-[#ded3be] hover:bg-[#faf6ee]"
            title="Open staff field collection denominations handover dialog"
          >
            <Wallet className="w-4 h-4 text-amber-700" />
            <span>{isCollectionStaff ? 'My Handover Denominations' : 'Staff Denominations'}</span>
          </button>

          {/* Settled Groups Toggle Button (Admin and Branch Manager only) */}
          {isManagerOrAdmin && (
            <button
              type="button"
              onClick={() => setShowCompletedGroups(prev => !prev)}
              className={`px-3 py-2 rounded-xl text-xs font-bold transition flex items-center gap-2 cursor-pointer shadow-xs border shrink-0 ${
                showCompletedGroups
                  ? 'bg-[#251b14] text-amber-300 border-amber-800/60'
                  : 'bg-white text-stone-700 border-[#ded3be] hover:bg-[#faf6ee]'
              }`}
              title={showCompletedGroups ? "Hide settled groups (Closed groups shown at top)" : "Show settled groups (Closed groups currently hidden)"}
            >
              {showCompletedGroups ? <Eye className="w-3.5 h-3.5 text-amber-400" /> : <EyeOff className="w-3.5 h-3.5 text-stone-500" />}
              <span className="hidden sm:inline">{showCompletedGroups ? 'Settled Groups (Shown)' : 'Settled Groups (Hidden)'}</span>
              <span className="sm:hidden">Settled</span>
              <span className={`text-[10px] px-1.5 py-0.2 rounded-full font-black ${
                showCompletedGroups ? 'bg-amber-400 text-stone-950' : 'bg-[#ece3d4] text-stone-700'
              }`}>
                {totalCompletedGroups}
              </span>
            </button>
          )}

          {/* Edit Collection Date Button / Selector (Placed right to Settled Groups) */}
          <div className={`flex items-center rounded-xl px-3 py-1.5 shadow-xs gap-2 shrink-0 border transition ${
            entryCollectionDate !== getTodayDateString()
              ? 'bg-amber-100/90 border-amber-600 ring-2 ring-amber-500/30'
              : 'bg-white border-[#ded3be]'
          }`}>
            <Edit3 className={`w-3.5 h-3.5 ${entryCollectionDate !== getTodayDateString() ? 'text-amber-800' : 'text-stone-500'}`} />
            <span className="text-[10px] font-black uppercase tracking-wider text-stone-600 hidden md:inline">
              Collection Date:
            </span>
            <input
              type="date"
              value={entryCollectionDate}
              onChange={(e) => {
                if (e.target.value) {
                  setEntryCollectionDate(e.target.value);
                }
              }}
              title="Database entry date stamped on recorded collections"
              className={`text-xs font-bold bg-transparent focus:outline-none cursor-pointer ${
                entryCollectionDate !== getTodayDateString() ? 'text-amber-950 font-black' : 'text-stone-800'
              }`}
            />
            {entryCollectionDate !== getTodayDateString() ? (
              <button
                type="button"
                onClick={() => setEntryCollectionDate(getTodayDateString())}
                className="text-[10px] bg-amber-600 hover:bg-amber-700 text-white px-2 py-0.5 rounded-md font-bold cursor-pointer transition shadow-xs whitespace-nowrap"
                title="Reset collection entry date to Today"
              >
                Reset Today
              </button>
            ) : (
              <span className="text-[10px] font-bold text-emerald-800 bg-emerald-100/70 px-1.5 py-0.5 rounded">
                Today
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Backdated / Custom Collection Entry Date Notice Banner */}
      {entryCollectionDate !== getTodayDateString() && (
        <div className="bg-amber-500/10 border-2 border-amber-500/40 rounded-2xl p-3 flex items-center justify-between gap-3 text-amber-950 shadow-xs">
          <div className="flex items-center gap-2.5">
            <CalendarDays className="w-5 h-5 text-amber-700 shrink-0" />
            <div>
              <p className="text-xs font-black">
                Custom Collection Entry Date Active: {new Date(entryCollectionDate + 'T12:00:00').toLocaleDateString('en-IN', { weekday: 'long', year: 'numeric', month: 'short', day: 'numeric' })}
              </p>
              <p className="text-[11px] text-amber-900/80 font-medium">
                All "Mark Paid", "Mark Whole Group Paid", and partial collections will be recorded in the database and ledger on this collection date.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setEntryCollectionDate(getTodayDateString())}
            className="px-3 py-1 bg-amber-700 hover:bg-amber-800 text-white text-xs font-bold rounded-xl transition cursor-pointer shrink-0 shadow-xs"
          >
            Reset to Today
          </button>
        </div>
      )}

      {/* Route & Officer Selection Bar */}
      <div className="flex flex-col gap-3">
        {/* Officer Switcher (Manager & Admin only: All Officers vs specific field collector) */}
        {isManagerOrAdmin && staffList.length > 0 && (
          <div className="flex items-center gap-2 flex-wrap bg-[#fdfbf7] p-2 rounded-2xl border border-[#ded3be]">
            <span className="text-xs font-bold text-stone-600 flex items-center gap-1.5 pl-1 shrink-0">
              <Users className="w-4 h-4 text-amber-700" />
              Officer View:
            </span>
            <div className="flex items-center bg-[#ece3d4] p-1 rounded-xl border border-[#ded3be] shadow-xs flex-wrap gap-1">
              <button
                type="button"
                onClick={() => setSelectedStaffId('ALL')}
                className={`px-3 py-1 rounded-lg text-xs font-bold transition cursor-pointer ${
                  selectedStaffId === 'ALL'
                    ? 'bg-[#251b14] text-amber-300 shadow-xs'
                    : 'text-stone-700 hover:text-stone-900'
                }`}
              >
                All Officers
              </button>
              {staffList.map((st: any) => (
                <button
                  key={st._id}
                  type="button"
                  onClick={() => setSelectedStaffId(st._id)}
                  className={`px-3 py-1 rounded-lg text-xs font-bold transition cursor-pointer ${
                    selectedStaffId === st._id
                      ? 'bg-[#251b14] text-amber-300 shadow-xs'
                      : 'text-stone-700 hover:text-stone-900'
                  }`}
                >
                  {st.name}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Route Tabs Bar (Dedicated horizontal scrollable bar with shrink-0 buttons) */}
        <div className="flex items-center gap-1.5 overflow-x-auto pb-1.5 max-w-full">
          {/* Weekly View Button for Manager and Admin */}
          {isManagerOrAdmin && (
            <button
              onClick={() => setSelectedDay('WEEKLY')}
              className={`px-4 py-2 rounded-xl text-xs font-bold transition flex items-center gap-2 cursor-pointer whitespace-nowrap shrink-0 ${
                selectedDay === 'WEEKLY'
                  ? 'bg-[#251b14] text-amber-300 border border-amber-800/60 shadow-xs'
                  : 'bg-white border border-[#ded3be] text-stone-700 hover:bg-[#faf6ee]'
              }`}
            >
              <FolderTree className="w-3.5 h-3.5 text-amber-500" />
              <span>WEEKLY VIEW</span>
            </button>
          )}

          {/* Daily Route Tabs */}
          {DAYS.map((day) => {
            const isToday = day === todayWeekday;
            const isSelected = selectedDay === day;

            return (
              <button
                key={day}
                onClick={() => handleDaySelect(day)}
                className={`px-4 py-2 rounded-xl text-xs font-bold transition flex items-center gap-2 cursor-pointer whitespace-nowrap shrink-0 ${
                  isSelected
                    ? 'bg-[#251b14] text-amber-300 border border-amber-800/60 shadow-xs'
                    : 'bg-white border border-[#ded3be] text-stone-600 hover:bg-[#faf6ee]'
                }`}
              >
                <Calendar className="w-3.5 h-3.5 text-amber-500" />
                <span>{day} ROUTE</span>
                {isToday && (
                  <span className={`text-[9px] px-1.5 py-0.2 rounded-md font-black tracking-wide uppercase ${
                    isSelected
                      ? 'bg-amber-400 text-stone-950'
                      : 'bg-amber-100 text-amber-900 border border-amber-300'
                  }`}>
                    Today
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {/* Search Bar Row (Cleanly placed below route tabs - NEVER overlays Sunday) */}
        <div className="flex items-center justify-between gap-3">
          <div className="relative flex-1 max-w-md">
            <Search className="w-4 h-4 text-stone-400 absolute left-3 top-2.5" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search borrower, phone, group code, area..."
              className="w-full pl-9 pr-8 py-2 bg-white border border-[#ded3be] rounded-xl text-xs font-medium text-stone-800 focus:outline-none focus:border-amber-600 shadow-xs"
            />
            {search && (
              <button
                onClick={() => setSearch('')}
                className="absolute right-2.5 top-2.5 text-stone-400 hover:text-stone-700 cursor-pointer"
                title="Clear search"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>

          {/* WEEKLY BREAKDOWN CARDS (When Weekly View is Selected) */}
          {isWeekly && (
            <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2.5">
              {DAYS.map((day) => {
                const dayStat = weeklyDays[day] || { expected: 0, collected: 0, remaining: 0, groupsCount: 0 };
                const isToday = day === todayWeekday;

                return (
                  <div
                    key={day}
                    onClick={() => handleDaySelect(day)}
                    className="bg-[#fffdfa] p-3.5 rounded-2xl border border-[#ded3be] shadow-xs cursor-pointer hover:border-amber-600 transition group"
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-[10px] font-black uppercase text-amber-950 flex items-center gap-1">
                        <span>{day}</span>
                        {isToday && (
                          <span className="text-[8px] bg-amber-200 text-amber-900 px-1 py-0.2 rounded font-black">
                            TODAY
                          </span>
                        )}
                      </span>
                      <ArrowRight className="w-3 h-3 text-stone-400 group-hover:text-amber-700 transition" />
                    </div>
                    <p className="text-base font-black text-stone-900 mt-1">
                      ₹{dayStat.expected?.toLocaleString('en-IN')}
                    </p>
                    <div className="flex items-center justify-between text-[10px] text-stone-500 font-medium mt-1">
                      <span className="text-emerald-700 font-bold">₹{dayStat.collected?.toLocaleString('en-IN')} paid</span>
                      <span>{dayStat.groupsCount || 0} groups</span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Route Quick Summary Cards */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="bg-[#fffdfa] p-3.5 rounded-2xl border border-[#ded3be] shadow-xs">
              <p className="text-[10px] font-bold text-stone-500 uppercase tracking-wider">
                {isWeekly ? 'Weekly Scheduled Groups' : 'Scheduled Groups'}
              </p>
              <p className="text-xl font-black text-stone-900 mt-0.5">
                {showCompletedGroups ? `${totalRouteGroups} Groups` : `${totalActiveGroups} Active Groups`}
              </p>
              <span className="text-[10px] text-amber-800 font-semibold">
                {totalRouteMembers} Active Borrowers {totalCompletedGroups > 0 && `• ${totalCompletedGroups} Settled`}
              </span>
            </div>
            <div className="bg-[#fffdfa] p-3.5 rounded-2xl border border-[#ded3be] shadow-xs">
              <p className="text-[10px] font-bold text-stone-500 uppercase tracking-wider">
                {isWeekly ? 'Weekly Total Expected Due' : 'Route Expected Due'}
              </p>
              <p className="text-xl font-black text-amber-950 mt-0.5">₹{totalRouteExpected.toLocaleString('en-IN')}</p>
              <span className="text-[10px] text-stone-500 font-medium">
                {isWeekly ? 'Consolidated 4-day routes' : `For ${selectedDay} collection`}
              </span>
            </div>
            <div className="bg-[#fffdfa] p-3.5 rounded-2xl border border-[#ded3be] shadow-xs">
              <p className="text-[10px] font-bold text-stone-500 uppercase tracking-wider">
                {isWeekly ? 'Weekly Collected' : 'Collected Today'}
              </p>
              <p className="text-xl font-black text-emerald-700 mt-0.5">₹{totalRouteCollected.toLocaleString('en-IN')}</p>
              <span className="text-[10px] text-emerald-800 font-semibold">
                Today marked as paid
              </span>
            </div>
            <div className="bg-[#fffdfa] p-3.5 rounded-2xl border border-[#ded3be] shadow-xs">
              <p className="text-[10px] font-bold text-stone-500 uppercase tracking-wider">Remaining Balance Due</p>
              <div className="flex items-baseline justify-between gap-1.5 mt-0.5">
                <p className="text-xl font-black text-rose-700">
                  ₹{totalRouteRemaining.toLocaleString('en-IN')}
                </p>
                <span className="text-xs font-black px-2 py-0.5 rounded-md bg-emerald-100 text-emerald-800 border border-emerald-300 shrink-0" title="Route Collection Efficiency">
                  {totalRouteExpected > 0 
                    ? `${Math.round((totalRouteCollected / totalRouteExpected) * 100)}%`
                    : '100%'}
                </span>
              </div>
              <span className="text-[10px] text-stone-500 font-medium">To be collected</span>
            </div>
          </div>

          {/* Groups in the Route */}
          <div className="space-y-6">
            {isLoading ? (
              <div className="bg-[#fffdfa] p-12 text-center text-xs text-stone-400 font-medium rounded-2xl border border-[#ded3be]">
                Loading {isWeekly ? 'weekly consolidated' : selectedDay} collection routes...
              </div>
            ) : displayGroups.length > 0 ? (
              displayGroups.map((item: any) => {
                const optAddedToGroup = item.members?.reduce((sum: number, mem: any) => {
                  if (optimisticPaidLoans[mem.loanId] && !mem.isPaidToday && mem.expectedAmount > 0) {
                    return sum + (optimisticPaidLoans[mem.loanId].amount || 0);
                  }
                  return sum;
                }, 0) || 0;
                const grpExpected = item.expectedTotal || 0;
                const grpCollected = (item.collectedToday || 0) + optAddedToGroup;
                const grpRemaining = item.remainingDue !== undefined 
                  ? Math.max(0, item.remainingDue - optAddedToGroup)
                  : Math.max(0, grpExpected - grpCollected);

                return (
                  <div key={item.group?._id} className="bg-[#fffdfa] rounded-2xl border border-[#ded3be] shadow-xs overflow-hidden">
                    {/* Group Card Header */}
                    <div className="p-4 bg-[#f6f0e4] border-b border-[#ded3be] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div>
                        <div className="flex items-center gap-2">
                          <h3 className="text-base font-black text-stone-900">{item.group?.name}</h3>
                          <span className="font-mono text-[11px] px-2.5 py-0.5 rounded-full bg-[#251b14] text-amber-300 font-bold border border-amber-800/60 shadow-xs">
                            Group #{item.group?.groupCode}
                          </span>
                          {isWeekly && item.collectionDay && (
                            <span className="text-[10px] font-black uppercase px-2 py-0.5 rounded-md bg-amber-200 text-amber-900 border border-amber-300">
                              {item.collectionDay}
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-stone-500 mt-1 font-medium">
                          Area: <strong className="text-stone-800">{item.group?.area || 'General Area'}</strong> &bull; Collector:{' '}
                          <strong className="text-amber-900">{item.group?.staffName || 'Staff'}</strong>
                        </p>
                      </div>

                      {/* Group Totals */}
                      <div className="flex flex-wrap items-center gap-3 sm:gap-4 text-xs font-semibold bg-[#fcf9f2] px-3.5 py-2 rounded-xl border border-[#ece3d4]">
                        <div>
                          <span className="text-stone-500 text-[10px] uppercase block font-bold">Expected Due</span>
                          <strong className="text-stone-900 font-black text-sm">₹{grpExpected.toLocaleString('en-IN')}</strong>
                        </div>
                        <div className="h-6 w-px bg-[#ded3be]" />
                        <div>
                          <span className="text-stone-500 text-[10px] uppercase block font-bold">Collected Today</span>
                          <strong className="text-emerald-700 font-black text-sm">₹{grpCollected.toLocaleString('en-IN')}</strong>
                        </div>
                        <div className="h-6 w-px bg-[#ded3be]" />
                        <div>
                          <span className="text-stone-500 text-[10px] uppercase block font-bold">Remaining Due</span>
                          <strong className="text-rose-700 font-black text-sm">₹{grpRemaining.toLocaleString('en-IN')}</strong>
                        </div>

                        {/* Whole Group Collection Button */}
                        <div className="sm:ml-auto flex items-center gap-2">
                          {grpRemaining > 0 ? (
                            <button
                              type="button"
                              onClick={() => handleMarkWholeGroupPaid(item)}
                              disabled={payingGroupId === item.group?._id}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-gradient-to-r from-emerald-700 to-teal-800 hover:from-emerald-600 hover:to-teal-700 text-white rounded-xl text-xs font-bold shadow-xs transition cursor-pointer disabled:opacity-50"
                              title={`Collect all remaining ₹${grpRemaining.toLocaleString('en-IN')} dues in this group`}
                            >
                              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-200" />
                              <span>{payingGroupId === item.group?._id ? 'Collecting...' : `Collect Full Group (₹${grpRemaining.toLocaleString('en-IN')})`}</span>
                            </button>
                          ) : (
                            <span className="inline-flex items-center gap-1 px-2.5 py-1 bg-emerald-100 text-emerald-800 rounded-lg text-xs font-bold border border-emerald-300">
                              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                              <span>Group 100% Cleared</span>
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Group Members Table */}
                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs">
                        <thead className="bg-[#fbf7f0] text-amber-950 font-bold uppercase tracking-wider border-b border-[#ded3be]">
                          <tr>
                            <th className="px-4 py-3">Borrower Name & Contact</th>
                            <th className="px-4 py-3">Loan Account</th>
                            <th className="px-4 py-3">Week Due</th>
                            <th className="px-4 py-3">Expected (₹)</th>
                            <th className="px-4 py-3">Status</th>
                            <th className="px-4 py-3 text-right">Collection Action</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#ece3d4]">
                          {item.members?.length > 0 ? (
                            [...item.members]
                              .sort((a: any, b: any) => {
                                const aBad = (a.installmentStatus === 'BAD_DEBT' || a.isBadDebt) ? 1 : 0;
                                const bBad = (b.installmentStatus === 'BAD_DEBT' || b.isBadDebt) ? 1 : 0;
                                if (aBad !== bBad) return aBad - bBad;
                                return 0;
                              })
                              .map((m: any) => {
                              const opt = optimisticPaidLoans[m.loanId];
                              const isOptPaid = Boolean(opt);
                              const hasMoreOverdueAfterOpt = isOptPaid && (m.overdueWeeks > 1);
                              const isFullyPaid = (isOptPaid && !hasMoreOverdueAfterOpt) || m.isPaidToday || m.installmentStatus === 'PAID' || !m.installmentNumber || m.expectedAmount <= 0;
                              const isPartial = !isFullyPaid && (m.installmentStatus === 'PARTIAL' || (m.installmentPaid > 0 && m.expectedAmount > 0));
                              const isPayingThis = Boolean(payingLoanIds[m.loanId]);
                              const displayExpected = (isOptPaid && !hasMoreOverdueAfterOpt) ? 0 : (m.installmentExpected || m.expectedAmount || m.todayPaid || 0);
                              const displayTodayPaid = (m.todayPaid || 0) + (isOptPaid ? opt.amount : 0);

                              return (
                                <tr key={m.loanId} className="hover:bg-[#fbf7f0] transition">
                                  {/* Borrower: Name, Contact & Nominee Contact */}
                                  <td className="px-4 py-3.5 space-y-0.5">
                                    <span className="font-bold text-stone-900 dark:text-stone-100 block text-xs">{m.customer?.name}</span>
                                    
                                    {/* Primary Contact */}
                                    {m.customer?.phone && m.customer.phone !== '-' && m.customer.phone.toLowerCase() !== 'no phone' ? (
                                      <div className="flex flex-wrap items-center gap-1">
                                        {m.customer.phone.split(/[/,]/).map((num: string, idx: number) => {
                                          const cleanNum = num.trim();
                                          if (!cleanNum) return null;
                                          return (
                                            <a
                                              key={idx}
                                              href={`tel:${cleanNum.replace(/[^0-9+]/g, '')}`}
                                              className="inline-flex items-center gap-1 text-[11px] font-mono text-stone-600 dark:text-stone-300 hover:text-emerald-700 dark:hover:text-emerald-400 font-bold transition cursor-pointer"
                                              title={`Click to call borrower ${m.customer.name} (${cleanNum})`}
                                            >
                                              <Phone className="w-2.5 h-2.5 text-emerald-600" />
                                              <span>{cleanNum}</span>
                                            </a>
                                          );
                                        })}
                                      </div>
                                    ) : (
                                      <span className="font-mono text-[11px] text-stone-400 block">-</span>
                                    )}

                                    {/* Nominee Contact */}
                                    {(m.nomineePhone || m.customer?.nomineePhone) && (m.nomineePhone || m.customer?.nomineePhone) !== '-' && (m.nomineePhone || m.customer?.nomineePhone).toLowerCase() !== 'no phone' && (
                                      <div className="flex flex-wrap items-center gap-1 pt-0.5">
                                        {(m.nomineePhone || m.customer?.nomineePhone).split(/[/,]/).map((num: string, idx: number) => {
                                          const cleanNomNum = num.trim();
                                          if (!cleanNomNum) return null;
                                          return (
                                            <a
                                              key={idx}
                                              href={`tel:${cleanNomNum.replace(/[^0-9+]/g, '')}`}
                                              className="inline-flex items-center gap-1 text-[10px] font-mono text-amber-800 dark:text-amber-400 hover:text-amber-600 dark:hover:text-amber-300 font-semibold transition cursor-pointer"
                                              title={`Click to call nominee ${m.nomineeName || m.customer?.nomineeName || ''} (${cleanNomNum})`}
                                            >
                                              <Phone className="w-2.5 h-2.5 text-amber-600 dark:text-amber-400" />
                                              <span>Nominee: {cleanNomNum}</span>
                                            </a>
                                          );
                                        })}
                                      </div>
                                    )}
                                  </td>

                                  {/* Loan Account */}
                                  <td className="px-4 py-3.5">
                                    <span className="font-mono font-bold text-stone-800">{m.loanNumber}</span>
                                    <span className="text-[10px] text-stone-500 block">
                                      Bal: ₹{m.outstandingTotal?.toLocaleString('en-IN')}
                                    </span>
                                  </td>

                                  {/* Week Due */}
                                  <td className="px-4 py-3.5">
                                    {m.installmentNumber ? (
                                      <div>
                                        <span className={`font-mono font-bold px-2 py-0.5 rounded-lg border text-xs ${
                                          m.installmentStatus === 'OVERDUE' || (m.overdueWeeks && m.overdueWeeks > 0)
                                            ? 'bg-rose-50 text-rose-900 border-rose-300 font-black'
                                            : 'bg-[#f6f0e4] text-amber-950 border-[#ded3be]'
                                        }`}>
                                          Week {m.installmentNumber} of {m.tenureWeeks || 32}
                                        </span>
                                        {m.dueDate && (
                                          <span className="text-[10px] text-stone-500 font-medium block mt-1">
                                            Due: {new Date(m.dueDate).toLocaleDateString('en-GB')}
                                          </span>
                                        )}
                                        {m.paidDate && (
                                          <div className="flex items-center gap-1 mt-0.5">
                                            <span className="text-[10px] text-emerald-800 font-bold">
                                              Collected: {new Date(m.paidDate).toLocaleDateString('en-GB')}
                                            </span>
                                            {isManagerOrAdmin && m.installmentId && (
                                              <button
                                                type="button"
                                                onClick={() => handlePromptEditCollectedDate(m)}
                                                className="text-stone-400 hover:text-amber-800 transition p-0.5 rounded cursor-pointer"
                                                title="Edit collected date in database"
                                              >
                                                <Edit3 className="w-2.5 h-2.5" />
                                              </button>
                                            )}
                                          </div>
                                        )}
                                        {m.overdueWeeks > 1 && (
                                          <span className="text-[10px] text-rose-700 font-bold block mt-1">
                                            {m.overdueWeeks} weeks due up to today
                                          </span>
                                        )}
                                      </div>
                                    ) : (
                                      <span className="font-bold text-emerald-700">All Weeks Cleared</span>
                                    )}
                                  </td>

                                  {/* Expected Amount */}
                                  <td className="px-4 py-3.5">
                                    <span className="font-black text-stone-900 text-sm">
                                      ₹{displayExpected.toLocaleString('en-IN')}
                                    </span>
                                    {isPartial && (
                                      <span className="text-[10px] text-amber-800 block font-semibold">
                                        Recd: ₹{m.installmentPaid?.toLocaleString('en-IN')}
                                      </span>
                                    )}
                                  </td>

                                  {/* Status Badge */}
                                  <td className="px-4 py-3.5">
                                    {isFullyPaid ? (
                                      <div>
                                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800 border border-emerald-300">
                                          <CheckCircle2 className="w-3 h-3" />
                                          <span>Paid</span>
                                        </span>
                                        {displayTodayPaid > 0 && (
                                          <span className="text-[10px] text-emerald-700 font-bold block mt-0.5">
                                            +₹{displayTodayPaid.toLocaleString('en-IN')} Collected
                                          </span>
                                        )}
                                      </div>
                                    ) : m.installmentStatus === 'BAD_DEBT' ? (
                                      <div>
                                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-black bg-purple-100 text-purple-900 border border-purple-300">
                                          <span>BAD DEBT</span>
                                        </span>
                                        <span className="text-[10px] text-purple-700 font-semibold block mt-0.5">
                                          Uncollectible
                                        </span>
                                      </div>
                                    ) : m.installmentStatus === 'OVERDUE' || (m.overdueWeeks && m.overdueWeeks > 0) ? (
                                      <div>
                                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-black bg-rose-100 text-rose-800 border border-rose-300">
                                          <AlertCircle className="w-3 h-3 text-rose-600" />
                                          <span>OVERDUE {m.overdueWeeks > 1 ? `(${m.overdueWeeks} Weeks)` : '(1 Week)'}</span>
                                        </span>
                                        {isPartial && (
                                          <span className="text-[10px] text-amber-800 font-bold block mt-0.5">
                                            Partial (₹{m.installmentPaid?.toLocaleString('en-IN')} Recd)
                                          </span>
                                        )}
                                        {displayTodayPaid > 0 && (
                                          <span className="text-[10px] text-emerald-700 font-bold block mt-0.5">
                                            +₹{displayTodayPaid.toLocaleString('en-IN')} Collected
                                          </span>
                                        )}
                                      </div>
                                    ) : isPartial ? (
                                      <div>
                                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-bold bg-amber-100 text-amber-900 border border-amber-300">
                                          <Clock className="w-3 h-3 text-amber-700" />
                                          <span>Partial (₹{m.installmentPaid} Recd)</span>
                                        </span>
                                        {displayTodayPaid > 0 && (
                                          <span className="text-[10px] text-emerald-700 font-bold block mt-0.5">
                                            +₹{displayTodayPaid.toLocaleString('en-IN')} Collected
                                          </span>
                                        )}
                                      </div>
                                    ) : (
                                      <div>
                                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-bold bg-stone-100 text-stone-700 border border-stone-300">
                                          <span>Pending</span>
                                        </span>
                                        {displayTodayPaid > 0 && (
                                          <span className="text-[10px] text-emerald-700 font-bold block mt-0.5">
                                            +₹{displayTodayPaid.toLocaleString('en-IN')} Collected
                                          </span>
                                        )}
                                      </div>
                                    )}
                                  </td>

                                  {/* Actions */}
                                  <td className="px-4 py-3.5 text-right">
                                    {!isFullyPaid ? (
                                      m.installmentStatus === 'BAD_DEBT' ? (
                                        <div className="flex items-center justify-end gap-2">
                                          <button
                                            onClick={() => handleQuickMarkPaid(m)}
                                            disabled={isPayingThis}
                                            className="inline-flex items-center gap-1 px-3 py-1.5 bg-purple-700 hover:bg-purple-600 text-white rounded-xl text-xs font-bold shadow-xs transition cursor-pointer disabled:opacity-50"
                                            title="Record recovery payment for this bad debt"
                                          >
                                            <CheckCircle2 className="w-3.5 h-3.5" />
                                            <span>{isPayingThis ? 'Recording...' : `Recover (₹${(m.expectedAmount || m.installmentExpected || 0).toLocaleString('en-IN')})`}</span>
                                          </button>
                                          <button
                                            onClick={() => handleOpenActionModal(m)}
                                            disabled={isPayingThis}
                                            className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-[#f6f0e4] dark:bg-[#251b14] hover:bg-[#ede3d0] dark:hover:bg-[#342419] text-amber-950 dark:text-amber-200 font-bold rounded-xl text-xs border border-[#ded3be] dark:border-[#442a1b] transition cursor-pointer disabled:opacity-50"
                                            title="Record recovery payment or account actions"
                                          >
                                            <SlidersHorizontal className="w-3.5 h-3.5 text-amber-700 dark:text-amber-400" />
                                            <span>Action</span>
                                          </button>
                                        </div>
                                      ) : (
                                        <div className="flex items-center justify-end gap-2">
                                          {/* 1-Click Fast Mark Paid Button */}
                                          <button
                                            onClick={() => handleQuickMarkPaid(m)}
                                            disabled={isPayingThis}
                                            className="inline-flex items-center gap-1 px-3 py-1.5 bg-emerald-700 hover:bg-emerald-600 text-white rounded-xl text-xs font-bold shadow-xs transition cursor-pointer disabled:opacity-50"
                                            title="Mark full installment as collected"
                                          >
                                            <CheckCircle2 className="w-3.5 h-3.5" />
                                            <span>{isPayingThis ? 'Recording...' : `Mark Paid (₹${m.expectedAmount?.toLocaleString('en-IN')})`}</span>
                                          </button>

                                          {/* Action Button */}
                                          <button
                                            onClick={() => handleOpenActionModal(m)}
                                            disabled={isPayingThis}
                                            className="inline-flex items-center gap-1 px-3 py-1.5 bg-[#f6f0e4] dark:bg-[#251b14] hover:bg-[#ede3d0] dark:hover:bg-[#342419] text-amber-950 dark:text-amber-200 font-bold rounded-xl text-xs border border-[#ded3be] dark:border-[#442a1b] shadow-2xs transition cursor-pointer disabled:opacity-50"
                                            title="Record partial repayment, mark advance due, or manage account"
                                          >
                                            <SlidersHorizontal className="w-3.5 h-3.5 text-amber-700 dark:text-amber-400" />
                                            <span>Action</span>
                                          </button>
                                        </div>
                                      )
                                    ) : (
                                      <div className="flex items-center justify-end gap-2">
                                        <span className="inline-flex items-center gap-1.5 text-emerald-700 dark:text-emerald-400 font-bold text-xs bg-emerald-50 dark:bg-emerald-950/40 px-2.5 py-1 rounded-lg border border-emerald-200 dark:border-emerald-800">
                                          <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                                          <span>Payment Recorded</span>
                                        </span>
                                        <button
                                          onClick={() => handleOpenActionModal(m)}
                                          className="inline-flex items-center gap-1 px-2.5 py-1 bg-white dark:bg-[#1a120b] hover:bg-[#faf6ee] dark:hover:bg-[#2c1d12] text-stone-700 dark:text-stone-300 font-bold rounded-lg text-xs border border-[#ded3be] dark:border-[#442a1b] shadow-2xs transition cursor-pointer"
                                          title="Record advance due or reverse recorded payment"
                                        >
                                          <SlidersHorizontal className="w-3.5 h-3.5 text-amber-700 dark:text-amber-400" />
                                          <span>Action</span>
                                        </button>
                                      </div>
                                    )}
                                  </td>
                                </tr>
                              );
                            })
                          ) : (
                            <tr>
                              <td colSpan={6} className="text-center py-6 text-stone-400 font-medium">
                                No active loan installments pending in this group.
                              </td>
                            </tr>
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>
                );
              })
            ) : (
              <div className="bg-[#fffdfa] p-12 text-center text-xs text-stone-500 font-medium rounded-2xl border border-[#ded3be] space-y-3">
                {totalCompletedGroups > 0 && !showCompletedGroups ? (
                  <div className="space-y-2">
                    <p className="text-sm font-black text-stone-900">
                      All {totalCompletedGroups} scheduled groups for {selectedDay} are settled (0 active installments due).
                    </p>
                    <p className="text-stone-500">
                      Inactive groups are hidden from daily collection by default.
                    </p>
                    <button
                      type="button"
                      onClick={() => setShowCompletedGroups(true)}
                      className="inline-flex items-center gap-1.5 px-4 py-2 bg-[#251b14] text-amber-300 font-bold rounded-xl text-xs hover:bg-[#322319] transition cursor-pointer shadow-xs"
                    >
                      <Eye className="w-3.5 h-3.5" />
                      <span>Show {totalCompletedGroups} Settled Groups</span>
                    </button>
                  </div>
                ) : user?.role === 'COLLECTION_STAFF' ? (
                  <div className="space-y-2 max-w-md mx-auto py-4">
                    <p className="text-sm font-black text-stone-900">
                      No routes scheduled for {user?.name || 'you'} on {selectedDay}.
                    </p>
                    <p className="text-stone-500 leading-relaxed">
                      Field routes are organized by weekday schedule. If your assigned routes run on <strong>Tuesday & Thursday</strong> (or <strong>Monday & Wednesday</strong>), click the route day tabs above to view your assigned groups and collect installments.
                    </p>
                  </div>
                ) : (
                  <p>No collection groups scheduled for {selectedDay}.</p>
                )}
              </div>
            )}
          </div>

      {/* Unified Collection & Account Action Modal */}
      {isActionModalOpen && actionMember && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-stone-950/70 p-4 backdrop-blur-xs">
          <div className="bg-[#fffdfa] dark:bg-[#1f1610] rounded-2xl max-w-lg w-full p-6 space-y-4 shadow-2xl border border-amber-900/30 dark:border-amber-700/30 max-h-[92vh] overflow-y-auto">
            
            {/* Header */}
            <div className="border-b border-[#ded3be] dark:border-[#442a1b] pb-3 flex items-start justify-between">
              <div>
                <h3 className="text-base font-black text-stone-900 dark:text-amber-100 flex items-center gap-2">
                  <SlidersHorizontal className="w-5 h-5 text-amber-700 dark:text-amber-400" />
                  <span>Account Action Center</span>
                </h3>
                <p className="text-xs text-stone-500 dark:text-stone-400 font-medium mt-0.5">
                  Collection, advance realization waterfall, and payment reversal.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setIsActionModalOpen(false)}
                className="p-1 rounded-lg hover:bg-stone-100 dark:hover:bg-[#2c1d12] text-stone-400 hover:text-stone-700 dark:hover:text-amber-200 transition"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Borrower & Loan Snapshot Card */}
            <div className="bg-[#f6f0e4] dark:bg-[#281b13] border border-[#ded3be] dark:border-[#442a1b] rounded-xl p-3 text-xs space-y-1.5 font-medium">
              <div className="flex justify-between items-center">
                <span className="text-stone-600 dark:text-stone-400">Borrower:</span>
                <span className="font-bold text-stone-900 dark:text-stone-100">{actionMember.customer?.name}</span>
              </div>
              <div className="flex justify-between items-center">
                <span className="text-stone-600 dark:text-stone-400">Loan Account:</span>
                <span className="font-mono text-stone-800 dark:text-amber-200 font-bold">{actionMember.loanNumber}</span>
              </div>
              <div className="flex justify-between items-center">
                <span className="text-stone-600 dark:text-stone-400">Current Week Status:</span>
                {actionMember.isPaidToday ? (
                  <span className="inline-flex items-center gap-1 text-emerald-800 dark:text-emerald-300 font-bold bg-emerald-100 dark:bg-emerald-950/60 px-2 py-0.5 rounded-md text-[11px]">
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                    Week {actionMember.installmentNumber} Paid (₹{actionMember.todayPaid} Collected)
                  </span>
                ) : (
                  <span className="font-bold text-amber-950 dark:text-amber-300">
                    Week {actionMember.installmentNumber} • ₹{(actionMember.expectedAmount || actionMember.installmentExpected || 0).toLocaleString('en-IN')} Due
                  </span>
                )}
              </div>
              <div className="flex justify-between items-center border-t border-[#ded3be] dark:border-[#442a1b] pt-1.5">
                <span className="text-stone-700 dark:text-stone-300 font-bold">Remaining Loan Balance:</span>
                <span className="font-black text-amber-950 dark:text-amber-200 text-sm">
                  ₹{(actionMember.outstandingTotal || 0).toLocaleString('en-IN')}
                </span>
              </div>
            </div>

            {/* Segmented Mode Tabs */}
            <div className="flex items-center gap-1 bg-[#ede4d3] dark:bg-[#281b13] p-1 rounded-xl border border-[#ded3be] dark:border-[#442a1b]">
              <button
                type="button"
                onClick={() => {
                  setActionTab('COLLECT');
                  setActionAmount(String(actionMember.expectedAmount || actionMember.installmentExpected || ''));
                }}
                className={`flex-1 py-1.5 px-2 rounded-lg text-xs font-bold transition flex items-center justify-center gap-1.5 cursor-pointer ${
                  actionTab === 'COLLECT'
                    ? 'bg-[#251b14] dark:bg-amber-600 text-amber-200 dark:text-stone-950 shadow-xs'
                    : 'text-stone-700 dark:text-stone-300 hover:text-stone-950'
                }`}
              >
                <Coins className="w-3.5 h-3.5" />
                <span>Collection / Partial</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setActionTab('ADVANCE');
                  const nextInst = actionMember.upcomingInstallments?.[0];
                  setActionAmount(String(nextInst?.expectedAmount || actionMember.installmentExpected || '800'));
                }}
                className={`flex-1 py-1.5 px-2 rounded-lg text-xs font-bold transition flex items-center justify-center gap-1.5 cursor-pointer ${
                  actionTab === 'ADVANCE'
                    ? 'bg-[#251b14] dark:bg-amber-600 text-amber-200 dark:text-stone-950 shadow-xs'
                    : 'text-stone-700 dark:text-stone-300 hover:text-stone-950'
                }`}
              >
                <FastForward className="w-3.5 h-3.5" />
                <span>Mark Advance Due</span>
              </button>

              <button
                type="button"
                onClick={() => setActionTab('REVERSE')}
                className={`flex-1 py-1.5 px-2 rounded-lg text-xs font-bold transition flex items-center justify-center gap-1.5 cursor-pointer ${
                  actionTab === 'REVERSE'
                    ? 'bg-rose-900 dark:bg-rose-700 text-rose-100 shadow-xs'
                    : actionMember.lastPaymentId
                      ? 'text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/30'
                      : 'text-stone-400 dark:text-stone-500 hover:text-stone-600'
                }`}
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Reverse</span>
                {actionMember.lastPaymentId && (
                  <span className="w-2 h-2 rounded-full bg-rose-500 animate-pulse"></span>
                )}
              </button>
            </div>

            {/* TAB 1: Collection / Partial Form */}
            {actionTab === 'COLLECT' && (
              <form onSubmit={handleActionSubmit} className="space-y-4 text-xs">
                {actionMember.isPaidToday && (
                  <div className="p-3 bg-emerald-50 dark:bg-emerald-950/40 rounded-xl border border-emerald-200 dark:border-emerald-800 space-y-2">
                    <p className="text-emerald-900 dark:text-emerald-200 font-bold flex items-center gap-1.5">
                      <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                      <span>Today's installment is already paid (₹{actionMember.todayPaid} received).</span>
                    </p>
                    <p className="text-stone-600 dark:text-stone-300 text-[11px]">
                      If the borrower is paying for next week or future installments right now, switch to the <strong>Mark Advance Due</strong> tab.
                    </p>
                    <button
                      type="button"
                      onClick={() => {
                        setActionTab('ADVANCE');
                        const nextInst = actionMember.upcomingInstallments?.[0];
                        setActionAmount(String(nextInst?.expectedAmount || actionMember.installmentExpected || '800'));
                      }}
                      className="inline-flex items-center gap-1 px-3 py-1 bg-amber-600 hover:bg-amber-500 text-stone-950 font-bold rounded-lg text-xs transition cursor-pointer"
                    >
                      <span>Switch to Mark Advance Due</span>
                      <ArrowRight className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}

                {/* Amount Input */}
                <div>
                  <label className="block font-bold text-stone-800 dark:text-stone-200 mb-1">
                    Amount Received (₹) *
                  </label>
                  <input
                    type="number"
                    required
                    min="1"
                    step="1"
                    value={actionAmount}
                    onChange={(e) => setActionAmount(e.target.value)}
                    placeholder="Enter received amount..."
                    className="w-full px-3 py-2.5 bg-white dark:bg-[#1a120b] border border-[#ded3be] dark:border-[#442a1b] rounded-xl text-lg font-black text-stone-900 dark:text-amber-200 focus:outline-none focus:border-amber-600 shadow-xs"
                  />

                  {/* Quick Presets */}
                  <div className="flex items-center gap-1.5 mt-2 flex-wrap">
                    {[actionMember.expectedAmount, actionMember.totalOverdueDue, 500].filter(Boolean).filter((val, i, arr) => arr.indexOf(val) === i).map((amt, idx) => (
                      <button
                        key={idx}
                        type="button"
                        onClick={() => setActionAmount(String(amt))}
                        className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border transition cursor-pointer ${
                          String(actionAmount) === String(amt)
                            ? 'bg-[#251b14] dark:bg-amber-600 text-amber-300 dark:text-stone-950 border-amber-800 dark:border-amber-600'
                            : 'bg-white dark:bg-[#1a120b] border-[#ded3be] dark:border-[#442a1b] text-stone-700 dark:text-stone-300 hover:bg-[#faf6ee] dark:hover:bg-[#2c1d12]'
                        }`}
                      >
                        {amt === actionMember.totalOverdueDue && actionMember.overdueWeeks > 1 
                          ? `Full Overdue (${actionMember.overdueWeeks} Wks): ₹${amt}` 
                          : amt === actionMember.expectedAmount 
                            ? `This Week: ₹${amt}` 
                            : `₹${amt}`}
                      </button>
                    ))}
                  </div>

                  {/* Live Waterfall Realization Breakdown Card */}
                  {liveWaterfallBreakdown && (
                    <div className="mt-3 p-3 bg-[#faf6ee] dark:bg-[#281b13] rounded-xl border border-[#ece3d4] dark:border-[#442a1b] space-y-2">
                      <div className="flex items-center justify-between text-[11px] font-bold text-amber-950 dark:text-amber-200 border-b border-[#ece3d4] dark:border-[#442a1b] pb-1.5">
                        <span className="flex items-center gap-1">
                          <SlidersHorizontal className="w-3.5 h-3.5 text-amber-700 dark:text-amber-400" />
                          Realization Waterfall (Exact Allocation)
                        </span>
                        <span className="text-[10px] text-stone-500 dark:text-stone-400 font-medium">Principal ➔ Interest ➔ Savings</span>
                      </div>
                      
                      <div className="grid grid-cols-3 gap-2 text-center">
                        <div className="p-1.5 bg-white dark:bg-[#1f1610] rounded-lg border border-[#e8dfcf] dark:border-[#382316]">
                          <span className="text-[10px] text-stone-500 dark:text-stone-400 block font-medium">Principal</span>
                          <span className="font-bold text-stone-900 dark:text-stone-100 text-xs">
                            ₹{liveWaterfallBreakdown.totalP.toLocaleString('en-IN')}
                          </span>
                        </div>
                        <div className="p-1.5 bg-white dark:bg-[#1f1610] rounded-lg border border-[#e8dfcf] dark:border-[#382316]">
                          <span className="text-[10px] text-stone-500 dark:text-stone-400 block font-medium">Interest</span>
                          <span className="font-bold text-amber-900 dark:text-amber-300 text-xs">
                            ₹{liveWaterfallBreakdown.totalI.toLocaleString('en-IN')}
                          </span>
                        </div>
                        <div className="p-1.5 bg-white dark:bg-[#1f1610] rounded-lg border border-[#e8dfcf] dark:border-[#382316]">
                          <span className="text-[10px] text-stone-500 dark:text-stone-400 block font-medium">Savings</span>
                          <span className="font-bold text-emerald-800 dark:text-emerald-300 text-xs">
                            ₹{liveWaterfallBreakdown.totalS.toLocaleString('en-IN')}
                          </span>
                        </div>
                      </div>

                      {/* Status indicator */}
                      <div className="text-[11px] pt-1">
                        {parseFloat(actionAmount) >= (actionMember.expectedAmount || 0) ? (
                          <span className="text-emerald-800 dark:text-emerald-300 font-bold flex items-center gap-1">
                            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                            Full installment will be marked as Paid!
                          </span>
                        ) : (
                          <span className="text-amber-900 dark:text-amber-300 font-semibold flex items-center gap-1">
                            <Clock className="w-3.5 h-3.5 text-amber-600" />
                            Partial payment. Remaining Week Due: <strong className="text-rose-700 dark:text-rose-300 font-bold ml-1">₹{Math.max(0, (actionMember.expectedAmount || 0) - parseFloat(actionAmount))}</strong>
                          </span>
                        )}
                      </div>
                    </div>
                  )}
                </div>

                {/* Collection Entry Date */}
                <div>
                  <label className="block font-bold text-stone-800 dark:text-stone-200 mb-1 flex items-center justify-between">
                    <span>Collection Date *</span>
                    <span className="text-[10px] text-stone-500 dark:text-stone-400 font-medium">Recorded in DB & ledger</span>
                  </label>
                  <input
                    type="date"
                    required
                    value={modalCollectionDate}
                    onChange={(e) => setModalCollectionDate(e.target.value)}
                    className="w-full px-3 py-2 bg-white dark:bg-[#1a120b] border border-[#ded3be] dark:border-[#442a1b] rounded-xl font-bold text-stone-900 dark:text-stone-100 focus:outline-none focus:border-amber-600 shadow-xs cursor-pointer"
                  />
                </div>

                {/* Payment Method */}
                <div>
                  <label className="block font-bold text-stone-800 dark:text-stone-200 mb-1">Payment Method</label>
                  <select
                    value={paymentMethod}
                    onChange={(e) => setPaymentMethod(e.target.value as any)}
                    className="w-full px-3 py-2 bg-white dark:bg-[#1a120b] border border-[#ded3be] dark:border-[#442a1b] rounded-xl font-bold text-stone-800 dark:text-stone-200 focus:outline-none focus:border-amber-600"
                  >
                    <option value="CASH">CASH (Field / Hand Collection)</option>
                    <option value="UPI">UPI (Google Pay / PhonePe)</option>
                    <option value="BANK_TRANSFER">BANK TRANSFER (Direct Account)</option>
                  </select>
                </div>

                {/* Optional Notes */}
                <div>
                  <label className="block font-bold text-stone-800 dark:text-stone-200 mb-1">Collection Notes (Optional)</label>
                  <input
                    type="text"
                    value={remarks}
                    onChange={(e) => setRemarks(e.target.value)}
                    placeholder="e.g. Paid in morning / will clear balance tomorrow"
                    className="w-full px-3 py-2 bg-white dark:bg-[#1a120b] border border-[#ded3be] dark:border-[#442a1b] rounded-xl font-medium text-stone-800 dark:text-stone-200 focus:outline-none focus:border-amber-600"
                  />
                </div>

                {/* Action Buttons */}
                <div className="flex items-center justify-end gap-2 pt-3 border-t border-[#ded3be] dark:border-[#442a1b]">
                  <button
                    type="button"
                    onClick={() => setIsActionModalOpen(false)}
                    className="px-4 py-2 border border-[#ded3be] dark:border-[#442a1b] rounded-xl font-bold text-stone-700 dark:text-stone-300 hover:bg-[#faf6ee] dark:hover:bg-[#281b13] transition cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={recordMutation.isPending}
                    className="px-4 py-2 bg-gradient-to-r from-amber-600 via-amber-500 to-yellow-600 hover:from-amber-500 hover:to-yellow-500 text-stone-950 rounded-xl font-bold shadow-md shadow-amber-900/20 transition cursor-pointer disabled:opacity-50"
                  >
                    {recordMutation.isPending ? 'Saving...' : 'Save Payment'}
                  </button>
                </div>
              </form>
            )}

            {/* TAB 2: Mark Advance Due Form */}
            {actionTab === 'ADVANCE' && (
              <form onSubmit={handleActionSubmit} className="space-y-4 text-xs">
                <div className="p-3 bg-amber-50 dark:bg-amber-950/40 rounded-xl border border-amber-200 dark:border-amber-800 text-[11px] text-amber-950 dark:text-amber-200 leading-relaxed">
                  <strong>Mark Advance Collection:</strong> Collect upcoming future installments in advance before their scheduled route date. Money is distributed strictly by waterfall (Principal ➔ Interest ➔ Savings) across future installments.
                </div>

                {/* Upcoming Installments List Preview */}
                {actionMember.upcomingInstallments && actionMember.upcomingInstallments.length > 0 && (
                  <div className="space-y-1.5">
                    <label className="block font-bold text-stone-700 dark:text-stone-300 text-[11px]">
                      Upcoming Future Installments:
                    </label>
                    <div className="space-y-1 max-h-36 overflow-y-auto pr-1">
                      {actionMember.upcomingInstallments.slice(0, 4).map((inst: any, idx: number) => {
                        const dueStr = inst.dueDate ? new Date(inst.dueDate).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' }) : 'Future';
                        return (
                          <div
                            key={idx}
                            className="flex items-center justify-between p-2 bg-white dark:bg-[#1a120b] border border-[#ded3be] dark:border-[#442a1b] rounded-lg text-xs"
                          >
                            <span className="font-bold text-stone-900 dark:text-stone-100 flex items-center gap-1.5">
                              <FastForward className="w-3.5 h-3.5 text-amber-600" />
                              <span>Week {inst.installmentNumber}</span>
                              <span className="text-[10px] text-stone-500 font-normal">({dueStr})</span>
                            </span>
                            <span className="font-black text-amber-950 dark:text-amber-200">
                              ₹{(inst.balanceAmount || inst.expectedAmount || 0).toLocaleString('en-IN')}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Amount Input */}
                <div>
                  <label className="block font-bold text-stone-800 dark:text-stone-200 mb-1">
                    Advance Amount Received (₹) *
                  </label>
                  <input
                    type="number"
                    required
                    min="1"
                    step="1"
                    value={actionAmount}
                    onChange={(e) => setActionAmount(e.target.value)}
                    placeholder="Enter advance amount..."
                    className="w-full px-3 py-2.5 bg-white dark:bg-[#1a120b] border border-[#ded3be] dark:border-[#442a1b] rounded-xl text-lg font-black text-stone-900 dark:text-amber-200 focus:outline-none focus:border-amber-600 shadow-xs"
                  />

                  {/* Quick Advance Week Presets */}
                  {actionMember.upcomingInstallments && actionMember.upcomingInstallments.length > 0 && (
                    <div className="flex items-center gap-1.5 mt-2 flex-wrap">
                      {[1, 2, 3].map((numWks) => {
                        const sumWks = actionMember.upcomingInstallments
                          .slice(0, numWks)
                          .reduce((s: number, i: any) => s + (i.balanceAmount || i.expectedAmount || 800), 0);
                        if (sumWks <= 0) return null;
                        return (
                          <button
                            key={numWks}
                            type="button"
                            onClick={() => setActionAmount(String(sumWks))}
                            className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border transition cursor-pointer ${
                              String(actionAmount) === String(sumWks)
                                ? 'bg-[#251b14] dark:bg-amber-600 text-amber-300 dark:text-stone-950 border-amber-800 dark:border-amber-600'
                                : 'bg-white dark:bg-[#1a120b] border-[#ded3be] dark:border-[#442a1b] text-stone-700 dark:text-stone-300 hover:bg-[#faf6ee] dark:hover:bg-[#2c1d12]'
                            }`}
                          >
                            +{numWks} {numWks === 1 ? 'Week' : 'Weeks'} Advance (₹{sumWks.toLocaleString('en-IN')})
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {/* Live Waterfall Advance Breakdown */}
                  {liveWaterfallBreakdown && (
                    <div className="mt-3 p-3 bg-[#faf6ee] dark:bg-[#281b13] rounded-xl border border-[#ece3d4] dark:border-[#442a1b] space-y-2">
                      <div className="flex items-center justify-between text-[11px] font-bold text-amber-950 dark:text-amber-200 border-b border-[#ece3d4] dark:border-[#442a1b] pb-1.5">
                        <span className="flex items-center gap-1">
                          <SlidersHorizontal className="w-3.5 h-3.5 text-amber-700 dark:text-amber-400" />
                          Advance Realization Breakdown
                        </span>
                        <span className="text-[10px] text-stone-500 dark:text-stone-400 font-medium">Waterfall Priority</span>
                      </div>
                      
                      <div className="grid grid-cols-3 gap-2 text-center">
                        <div className="p-1.5 bg-white dark:bg-[#1f1610] rounded-lg border border-[#e8dfcf] dark:border-[#382316]">
                          <span className="text-[10px] text-stone-500 dark:text-stone-400 block font-medium">Principal</span>
                          <span className="font-bold text-stone-900 dark:text-stone-100 text-xs">
                            ₹{liveWaterfallBreakdown.totalP.toLocaleString('en-IN')}
                          </span>
                        </div>
                        <div className="p-1.5 bg-white dark:bg-[#1f1610] rounded-lg border border-[#e8dfcf] dark:border-[#382316]">
                          <span className="text-[10px] text-stone-500 dark:text-stone-400 block font-medium">Interest</span>
                          <span className="font-bold text-amber-900 dark:text-amber-300 text-xs">
                            ₹{liveWaterfallBreakdown.totalI.toLocaleString('en-IN')}
                          </span>
                        </div>
                        <div className="p-1.5 bg-white dark:bg-[#1f1610] rounded-lg border border-[#e8dfcf] dark:border-[#382316]">
                          <span className="text-[10px] text-stone-500 dark:text-stone-400 block font-medium">Savings</span>
                          <span className="font-bold text-emerald-800 dark:text-emerald-300 text-xs">
                            ₹{liveWaterfallBreakdown.totalS.toLocaleString('en-IN')}
                          </span>
                        </div>
                      </div>

                      {/* Advance Weeks Covered Indicator */}
                      {liveWaterfallBreakdown.weeksSummary && liveWaterfallBreakdown.weeksSummary.length > 0 && (
                        <div className="text-[11px] pt-1 space-y-1">
                          <span className="text-stone-600 dark:text-stone-400 font-medium block">
                            Installments Covered by this Advance:
                          </span>
                          <div className="flex flex-wrap gap-1">
                            {liveWaterfallBreakdown.weeksSummary.map((w: any, idx: number) => (
                              <span
                                key={idx}
                                className={`px-2 py-0.5 rounded-md font-bold text-[10px] ${
                                  w.isFull
                                    ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-800'
                                    : 'bg-amber-100 dark:bg-amber-950/60 text-amber-900 dark:text-amber-300 border border-amber-300 dark:border-amber-800'
                                }`}
                              >
                                Week {w.week}: ₹{w.amount} ({w.isFull ? 'Full Paid ✓' : 'Partial'})
                              </span>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* Collection Entry Date */}
                <div>
                  <label className="block font-bold text-stone-800 dark:text-stone-200 mb-1 flex items-center justify-between">
                    <span>Payment Date *</span>
                    <span className="text-[10px] text-stone-500 dark:text-stone-400 font-medium">Physical cash realization date</span>
                  </label>
                  <input
                    type="date"
                    required
                    value={modalCollectionDate}
                    onChange={(e) => setModalCollectionDate(e.target.value)}
                    className="w-full px-3 py-2 bg-white dark:bg-[#1a120b] border border-[#ded3be] dark:border-[#442a1b] rounded-xl font-bold text-stone-900 dark:text-stone-100 focus:outline-none focus:border-amber-600 shadow-xs cursor-pointer"
                  />
                </div>

                {/* Payment Method */}
                <div>
                  <label className="block font-bold text-stone-800 dark:text-stone-200 mb-1">Payment Method</label>
                  <select
                    value={paymentMethod}
                    onChange={(e) => setPaymentMethod(e.target.value as any)}
                    className="w-full px-3 py-2 bg-white dark:bg-[#1a120b] border border-[#ded3be] dark:border-[#442a1b] rounded-xl font-bold text-stone-800 dark:text-stone-200 focus:outline-none focus:border-amber-600"
                  >
                    <option value="CASH">CASH (Field / Hand Collection)</option>
                    <option value="UPI">UPI (Google Pay / PhonePe)</option>
                    <option value="BANK_TRANSFER">BANK TRANSFER (Direct Account)</option>
                  </select>
                </div>

                {/* Optional Notes */}
                <div>
                  <label className="block font-bold text-stone-800 dark:text-stone-200 mb-1">Advance Notes (Optional)</label>
                  <input
                    type="text"
                    value={remarks}
                    onChange={(e) => setRemarks(e.target.value)}
                    placeholder="e.g. Borrower traveling next week / paid in advance"
                    className="w-full px-3 py-2 bg-white dark:bg-[#1a120b] border border-[#ded3be] dark:border-[#442a1b] rounded-xl font-medium text-stone-800 dark:text-stone-200 focus:outline-none focus:border-amber-600"
                  />
                </div>

                {/* Action Buttons */}
                <div className="flex items-center justify-end gap-2 pt-3 border-t border-[#ded3be] dark:border-[#442a1b]">
                  <button
                    type="button"
                    onClick={() => setIsActionModalOpen(false)}
                    className="px-4 py-2 border border-[#ded3be] dark:border-[#442a1b] rounded-xl font-bold text-stone-700 dark:text-stone-300 hover:bg-[#faf6ee] dark:hover:bg-[#281b13] transition cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={recordMutation.isPending}
                    className="px-4 py-2 bg-gradient-to-r from-amber-600 via-amber-500 to-yellow-600 hover:from-amber-500 hover:to-yellow-500 text-stone-950 rounded-xl font-bold shadow-md shadow-amber-900/20 transition cursor-pointer disabled:opacity-50"
                  >
                    {recordMutation.isPending ? 'Recording Advance...' : 'Record Advance Collection'}
                  </button>
                </div>
              </form>
            )}

            {/* TAB 3: Payment Reversal Form */}
            {actionTab === 'REVERSE' && (
              <form onSubmit={handleActionSubmit} className="space-y-4 text-xs">
                {!actionMember.lastPaymentId ? (
                  <div className="p-4 bg-stone-100 dark:bg-[#281b13] rounded-xl border border-stone-200 dark:border-[#442a1b] text-center space-y-2">
                    <p className="font-bold text-stone-800 dark:text-stone-200">
                      No Payment Recorded on Current Route Date
                    </p>
                    <p className="text-stone-500 dark:text-stone-400 text-[11px]">
                      Payment reversal is available only when a collection was recorded on the viewed date for this loan.
                    </p>
                  </div>
                ) : (
                  <>
                    {/* Recorded Payment Details Card */}
                    <div className="p-3.5 bg-rose-50 dark:bg-rose-950/40 rounded-xl border border-rose-200 dark:border-rose-900/60 space-y-2">
                      <div className="flex items-center justify-between text-rose-950 dark:text-rose-200 font-bold border-b border-rose-200 dark:border-rose-900/60 pb-1.5">
                        <span className="flex items-center gap-1.5">
                          <RotateCcw className="w-4 h-4 text-rose-600 dark:text-rose-400" />
                          <span>Active Collection Receipt to Revert</span>
                        </span>
                        <span className="font-mono text-xs">{actionMember.lastReceiptNumber || 'RECEIPT'}</span>
                      </div>

                      <div className="grid grid-cols-2 gap-2 text-xs pt-1">
                        <div>
                          <span className="text-stone-500 dark:text-stone-400 block text-[10px]">Collected Amount</span>
                          <span className="font-black text-rose-900 dark:text-rose-200 text-base">
                            ₹{(actionMember.lastPaymentAmount || 0).toLocaleString('en-IN')}
                          </span>
                        </div>
                        <div>
                          <span className="text-stone-500 dark:text-stone-400 block text-[10px]">Payment Method</span>
                          <span className="font-bold text-stone-800 dark:text-stone-200">
                            {actionMember.lastPaymentMethod || 'CASH'}
                          </span>
                        </div>
                      </div>

                      <p className="text-[11px] text-rose-800 dark:text-rose-300 leading-relaxed pt-1">
                        Reversing this payment will restore the installment to <strong>UNPAID</strong>, re-increment the loan's outstanding balance, and generate a compensating debit entry in the branch cashbook.
                      </p>
                    </div>

                    {/* Reversal Reason Input */}
                    <div>
                      <label className="block font-bold text-stone-800 dark:text-stone-200 mb-1">
                        Reason for Reversal *
                      </label>
                      <input
                        type="text"
                        required
                        value={reversalReason}
                        onChange={(e) => setReversalReason(e.target.value)}
                        placeholder="e.g. Accidental click on wrong member / Borrower cancelled payment"
                        className="w-full px-3 py-2.5 bg-white dark:bg-[#1a120b] border border-[#ded3be] dark:border-[#442a1b] rounded-xl font-medium text-stone-900 dark:text-stone-100 focus:outline-none focus:border-rose-600 shadow-xs"
                      />
                    </div>

                    {/* Actions */}
                    <div className="flex items-center justify-end gap-2 pt-3 border-t border-[#ded3be] dark:border-[#442a1b]">
                      <button
                        type="button"
                        onClick={() => setIsActionModalOpen(false)}
                        className="px-4 py-2 border border-[#ded3be] dark:border-[#442a1b] rounded-xl font-bold text-stone-700 dark:text-stone-300 hover:bg-[#faf6ee] dark:hover:bg-[#281b13] transition cursor-pointer"
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        disabled={reverseMutation.isPending}
                        className="px-4 py-2 bg-rose-600 hover:bg-rose-500 text-white rounded-xl font-bold shadow-md shadow-rose-900/20 transition cursor-pointer disabled:opacity-50 flex items-center gap-1.5"
                      >
                        <RotateCcw className="w-4 h-4" />
                        <span>{reverseMutation.isPending ? 'Reversing...' : 'Confirm Reversal & Restore Unpaid'}</span>
                      </button>
                    </div>
                  </>
                )}
              </form>
            )}

          </div>
        </div>
      )}

      {/* Staff Field Collection Denominations Handover Modal */}
      {isStaffDenomModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-stone-950/80 p-4 backdrop-blur-xs">
          <div className="bg-[#fffdfa] dark:bg-[#1a120c] rounded-2xl max-w-4xl w-full p-5 sm:p-6 space-y-4 shadow-2xl border border-amber-900/40 dark:border-[#442a1b] max-h-[92vh] overflow-y-auto">
            {/* Modal Header */}
            <div className="flex flex-col gap-3 border-b border-[#ded3be] dark:border-[#382316] pb-3">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <h3 className="text-base font-black text-stone-900 dark:text-white flex items-center gap-2">
                    <Wallet className="w-5 h-5 text-amber-600 dark:text-amber-400" />
                    <span>{isCollectionStaff ? 'My Route Collection Denominations' : 'Staff Field Collection Denominations'}</span>
                  </h3>
                  <p className="text-xs text-stone-500 dark:text-stone-300 font-medium mt-0.5">
                    {isCollectionStaff 
                      ? `Enter currency notes and bank payments collected on your route (${user?.name || ''})`
                      : `Enter currency notes and bank payments collected by field officers (${activeStaffList.map((s: any) => s.name).join(', ')})`}
                  </p>
                </div>

                <div className="flex items-center gap-2 self-end sm:self-auto">
                  <input
                    type="date"
                    value={denomDate}
                    onChange={(e) => setDenomDate(e.target.value)}
                    className="px-2.5 py-1.5 bg-white dark:bg-[#2c1c12] border border-[#ded3be] dark:border-[#442a1b] rounded-xl text-xs font-bold text-stone-800 dark:text-stone-100 focus:outline-none focus:border-amber-600 shadow-xs"
                  />
                  <button
                    type="button"
                    onClick={handleSaveStaffDenominations}
                    disabled={saveDenomMutation.isPending}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 bg-gradient-to-r from-amber-600 via-amber-500 to-yellow-600 hover:from-amber-500 hover:to-yellow-500 text-stone-950 font-black rounded-xl text-xs shadow-md shadow-amber-900/20 transition cursor-pointer disabled:opacity-50"
                  >
                    <Save className="w-3.5 h-3.5" />
                    <span>{saveDenomMutation.isPending ? 'Saving...' : isCollectionStaff ? 'Save My Handover' : 'Save Staff Handover'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setIsStaffDenomModalOpen(false)}
                    className="p-1.5 text-stone-400 hover:text-stone-700 dark:hover:text-stone-200 hover:bg-[#f6f0e4] dark:hover:bg-[#2c1c12] rounded-lg transition cursor-pointer"
                    title="Close"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              </div>

              {/* Staff Switcher inside Modal for Manager / Admin */}
              {!isCollectionStaff && (
                <div className="flex items-center gap-2 pt-1 border-t border-[#ece3d4] dark:border-[#382316] overflow-x-auto pb-1">
                  <span className="text-xs font-bold text-stone-600 dark:text-stone-300 shrink-0">Officer View:</span>
                  <div className="flex items-center gap-1.5 p-1 bg-[#ede3d0]/60 dark:bg-[#2c1c12] rounded-xl">
                    <button
                      type="button"
                      onClick={() => setModalStaffTab('ALL')}
                      className={`px-3 py-1 rounded-lg text-xs font-bold transition cursor-pointer whitespace-nowrap ${
                        modalStaffTab === 'ALL'
                          ? 'bg-[#251b14] dark:bg-amber-600 text-amber-300 dark:text-stone-950 shadow-xs'
                          : 'text-stone-700 dark:text-stone-300 hover:text-stone-900 dark:hover:text-white'
                      }`}
                    >
                      All Staff (Consolidated)
                    </button>
                    {activeStaffList.map((s: any) => {
                      const sKey = s.name.toUpperCase().trim();
                      return (
                        <button
                          key={sKey}
                          type="button"
                          onClick={() => setModalStaffTab(sKey)}
                          className={`px-3 py-1 rounded-lg text-xs font-bold transition cursor-pointer whitespace-nowrap ${
                            modalStaffTab === sKey
                              ? 'bg-[#251b14] dark:bg-amber-600 text-amber-300 dark:text-stone-950 shadow-xs'
                              : 'text-stone-700 dark:text-stone-300 hover:text-stone-900 dark:hover:text-white'
                          }`}
                        >
                          {s.name}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            {/* Dynamic Staff Denomination Tables */}
            <div className={modalStaffTab === 'ALL' && activeStaffList.length > 1 ? "grid grid-cols-1 md:grid-cols-2 gap-4" : "max-w-md mx-auto w-full"}>
              {(modalStaffTab === 'ALL' ? activeStaffList : activeStaffList.filter((s: any) => s.name.toUpperCase().trim() === modalStaffTab)).map((staffObj: any) => {
                const sKey = staffObj.name.toUpperCase().trim();
                const form = staffDenomForms[sKey] || emptyStaffForm;
                const staffTotal = calcStaffTotal(form);

                return (
                  <div key={sKey} className="bg-white dark:bg-[#23160e] rounded-2xl border border-[#ded3be] dark:border-[#442a1b] shadow-sm overflow-hidden">
                    <div className="p-3 bg-gradient-to-r from-[#2a1c12] via-[#1e140d] to-[#2a1c12] border-b border-amber-900/50 text-center">
                      <h4 className="text-xs font-black text-amber-300 tracking-widest uppercase flex items-center justify-center gap-2">
                        <Users className="w-3.5 h-3.5 text-amber-400" />
                        <span>{staffObj.name}</span>
                      </h4>
                    </div>
                    <div className="p-3 bg-[#faf6ee]/50 dark:bg-[#1a110a]">
                      <table className="w-full text-center text-xs font-semibold">
                        <thead className="bg-[#f6f0e4] dark:bg-[#2c1c12] text-amber-950 dark:text-amber-300 border-b border-[#ded3be] dark:border-[#442a1b] text-[11px] font-bold uppercase tracking-wider">
                          <tr>
                            <th className="py-2 px-3 text-left">Denomination</th>
                            <th className="py-2 px-2 text-center">Count</th>
                            <th className="py-2 px-3 text-right">Amount (₹)</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#ece3d4] dark:divide-[#382316]">
                          {[500, 200, 100, 50, 20, 10].map((denom) => {
                            const fieldKey = `notes${denom}` as keyof StaffDenomForm;
                            const countVal = form[fieldKey] || 0;
                            return (
                              <tr key={denom} className="hover:bg-[#f6f0e4]/60 dark:hover:bg-[#2c1c12]/60 transition">
                                <td className="py-2 px-3 text-left">
                                  <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-amber-100/70 dark:bg-amber-950/60 text-amber-900 dark:text-amber-300 font-mono font-black text-xs border border-amber-300/50 dark:border-amber-800/50">
                                    ₹{denom}
                                  </span>
                                </td>
                                <td className="py-2 px-2 text-center">
                                  <input
                                    type="number"
                                    min="0"
                                    value={countVal === 0 ? '' : countVal}
                                    placeholder="0"
                                    onChange={(e) => {
                                      const v = e.target.value;
                                      handleUpdateStaffField(sKey, fieldKey, v === '' ? 0 : (parseInt(v, 10) || 0));
                                    }}
                                    className="w-18 px-2 py-1 text-center font-bold text-stone-900 dark:text-white bg-white dark:bg-[#2c1c12] border border-stone-300 dark:border-[#442a1b] rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-500 focus:border-amber-500 transition shadow-inner font-mono text-xs"
                                  />
                                </td>
                                <td className="py-2 px-3 text-right font-black font-mono text-stone-900 dark:text-white">
                                  {(countVal * denom).toLocaleString('en-IN')}
                                </td>
                              </tr>
                            );
                          })}
                          <tr className="hover:bg-[#f6f0e4]/60 dark:hover:bg-[#2c1c12]/60 transition">
                            <td className="py-2 px-3 text-left">
                              <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-sky-100 dark:bg-sky-950/60 text-sky-900 dark:text-sky-300 font-mono font-black text-xs border border-sky-300/50 dark:border-sky-800/50">
                                SB Acc
                              </span>
                            </td>
                            <td className="py-2 px-2 text-center">
                              <input
                                type="number"
                                min="0"
                                value={form.sbAcc === 0 ? '' : form.sbAcc}
                                placeholder="0"
                                onChange={(e) => {
                                  const v = e.target.value;
                                  handleUpdateStaffField(sKey, 'sbAcc', v === '' ? 0 : (parseFloat(v) || 0));
                                }}
                                className="w-22 px-2 py-1 text-center font-bold text-stone-900 dark:text-white bg-white dark:bg-[#2c1c12] border border-stone-300 dark:border-[#442a1b] rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-500 focus:border-amber-500 transition shadow-inner font-mono text-xs"
                              />
                            </td>
                            <td className="py-2 px-3 text-right font-black font-mono text-stone-900 dark:text-white">
                              {form.sbAcc.toLocaleString('en-IN')}
                            </td>
                          </tr>
                          <tr className="hover:bg-[#f6f0e4]/60 dark:hover:bg-[#2c1c12]/60 transition">
                            <td className="py-2 px-3 text-left">
                              <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-blue-100 dark:bg-blue-950/60 text-blue-900 dark:text-blue-300 font-mono font-black text-xs border border-blue-300/50 dark:border-blue-800/50">
                                CA Acc
                              </span>
                            </td>
                            <td className="py-2 px-2 text-center">
                              <input
                                type="number"
                                min="0"
                                value={form.caAcc === 0 ? '' : form.caAcc}
                                placeholder="0"
                                onChange={(e) => {
                                  const v = e.target.value;
                                  handleUpdateStaffField(sKey, 'caAcc', v === '' ? 0 : (parseFloat(v) || 0));
                                }}
                                className="w-22 px-2 py-1 text-center font-bold text-stone-900 dark:text-white bg-white dark:bg-[#2c1c12] border border-stone-300 dark:border-[#442a1b] rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-500 focus:border-amber-500 transition shadow-inner font-mono text-xs"
                              />
                            </td>
                            <td className="py-2 px-3 text-right font-black font-mono text-stone-900 dark:text-white">
                              {form.caAcc.toLocaleString('en-IN')}
                            </td>
                          </tr>
                        </tbody>
                        <tfoot>
                          <tr className="border-t-2 border-amber-600/70 bg-gradient-to-r from-amber-500/10 via-amber-500/20 to-amber-500/10 dark:from-amber-950/40 dark:via-amber-900/30 dark:to-amber-950/40 font-black text-xs text-stone-950 dark:text-white">
                            <td colSpan={2} className="py-2.5 px-3 text-center tracking-wider text-amber-950 dark:text-amber-300 font-bold uppercase">
                              TOTAL
                            </td>
                            <td className="py-2.5 px-3 text-right font-black font-mono text-sm text-stone-950 dark:text-amber-300">
                              ₹{staffTotal.toLocaleString('en-IN')}
                            </td>
                          </tr>
                        </tfoot>
                      </table>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Handover Summary & Modal Footer */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-3 border-t border-[#ded3be] dark:border-[#382316]">
              <div className="text-xs font-bold text-stone-700 dark:text-stone-300">
                {modalStaffTab === 'ALL' ? (
                  <>
                    Combined Staff Handover Total:{' '}
                    <strong className="text-emerald-700 dark:text-emerald-400 text-sm font-black font-mono">
                      ₹{grandCombinedTotal.toLocaleString('en-IN')}
                    </strong>
                  </>
                ) : (
                  <>
                    {activeStaffList.find((s: any) => s.name.toUpperCase().trim() === modalStaffTab)?.name || modalStaffTab} Handover Total:{' '}
                    <strong className="text-emerald-700 dark:text-emerald-400 text-sm font-black font-mono">
                      ₹{(calcStaffTotal(staffDenomForms[modalStaffTab])).toLocaleString('en-IN')}
                    </strong>
                  </>
                )}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setIsStaffDenomModalOpen(false)}
                  className="px-4 py-2 border border-[#ded3be] dark:border-[#442a1b] rounded-xl text-xs font-bold text-stone-700 dark:text-stone-300 hover:bg-[#faf6ee] dark:hover:bg-[#2c1c12] transition cursor-pointer"
                >
                  Close
                </button>
                <button
                  type="button"
                  onClick={handleSaveStaffDenominations}
                  disabled={saveDenomMutation.isPending}
                  className="px-4 py-2 bg-gradient-to-r from-amber-600 via-amber-500 to-yellow-600 hover:from-amber-500 hover:to-yellow-500 text-stone-950 rounded-xl text-xs font-black shadow-md shadow-amber-900/20 transition cursor-pointer disabled:opacity-50 flex items-center gap-1.5"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>{saveDenomMutation.isPending ? 'Saving...' : isCollectionStaff ? 'Save My Handover' : 'Save Staff Handover'}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};