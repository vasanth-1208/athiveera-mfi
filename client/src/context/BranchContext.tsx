import React, { createContext, useContext, useState, useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Branch } from '../types';
import { api } from '../services/api';
import { useAuth } from './AuthContext';

interface BranchContextType {
  branches: Branch[];
  selectedBranchId: string;
  setSelectedBranchId: (id: string) => void;
  selectedBranch: Branch | null;
  refreshBranches: () => void;
  canSwitchBranch: boolean;
  isReadOnlyBranch: boolean;
}

const BranchContext = createContext<BranchContextType | undefined>(undefined);

function extractBranchId(val: any): string {
  if (!val) return '';
  if (typeof val === 'object') {
    const id = val._id || val.id;
    return id ? String(id).trim() : '';
  }
  const str = String(val).trim();
  if (str === '[object Object]' || str === 'undefined' || str === 'null') {
    return '';
  }
  return str;
}

const CACHED_BRANCHES_KEY = 'athiveera_cached_branches';

export const BranchProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const queryClient = useQueryClient();
  const { user, isAdmin } = useAuth();
  const [branches, setBranches] = useState<Branch[]>(() => {
    try {
      const raw = localStorage.getItem(CACHED_BRANCHES_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  });

  const isBranchAdmin = user?.role === 'BRANCH_ADMIN';
  const isManager = user?.role === 'BRANCH_MANAGER';
  const canSwitchBranch = isAdmin || isBranchAdmin;
  const staffBranchId = extractBranchId(user?.branchId) || extractBranchId(user?.branch);

  const [selectedBranchId, setSelectedBranchId] = useState<string>(() => {
    const raw = localStorage.getItem('athiveera_selected_branch');
    const cleaned = extractBranchId(raw);
    if (raw && !cleaned) {
      localStorage.removeItem('athiveera_selected_branch');
    }
    return cleaned;
  });

  const applyBranchesList = (branchList: Branch[]) => {
    setBranches(branchList);

    // Find primary operating branch (Pollachi) where active records reside
    const pollachi = branchList.find((b: Branch) => b.code === 'PL' || b.code === 'POLLACHI');
    const defaultBranch = pollachi || branchList[0];

    // If non-admin and not branch admin, lock to assigned branch
    if (!canSwitchBranch && staffBranchId) {
      setSelectedBranchId(staffBranchId);
      localStorage.setItem('athiveera_selected_branch', staffBranchId);
    } else if (!canSwitchBranch) {
      setSelectedBranchId('');
    } else {
      // Admin or Branch Admin logic:
      const rawStored = localStorage.getItem('athiveera_selected_branch');
      const storedId = extractBranchId(rawStored);
      const isExplicit = localStorage.getItem('athiveera_branch_explicit') === 'true';
      const existsInDb = branchList.some((b: Branch) => b._id === storedId);

      if (isAdmin && isExplicit && rawStored === '') {
        // ONLY MAIN_ADMIN may explicitly view Consolidated (All Branches) across sessions
        setSelectedBranchId('');
      } else if (isExplicit && existsInDb && storedId) {
        // User explicitly chose an existing branch
        setSelectedBranchId(storedId);
      } else {
        // Default to user's assigned branch if Branch Admin or Manager, else Pollachi/default
        const chosenId = ((isBranchAdmin || isManager) && staffBranchId) ? staffBranchId : (defaultBranch ? defaultBranch._id : '');
        setSelectedBranchId(chosenId);
        localStorage.setItem('athiveera_selected_branch', chosenId);
      }
    }
  };

  const loadBranches = () => {
    if (!user) return;
    if (!navigator.onLine) {
      if (branches.length > 0) {
        applyBranchesList(branches);
      } else if (!canSwitchBranch && staffBranchId) {
        setSelectedBranchId(staffBranchId);
      }
      return;
    }
    api.getBranches()
      .then((res: any) => {
        if (res.success && Array.isArray(res.branches)) {
          try {
            localStorage.setItem(CACHED_BRANCHES_KEY, JSON.stringify(res.branches));
          } catch {
            // ignore quota
          }
          applyBranchesList(res.branches);
        }
      })
      .catch((err) => {
        console.warn('Failed to load branches online, using cached copy:', err);
        if (branches.length > 0) {
          applyBranchesList(branches);
        } else if (!canSwitchBranch && staffBranchId) {
          setSelectedBranchId(staffBranchId);
        }
      });
  };

  useEffect(() => {
    loadBranches();
  }, [user, isAdmin, isBranchAdmin, isManager]);

  const handleSetSelectedBranch = (id: string) => {
    if (!canSwitchBranch) return;
    const cleanId = extractBranchId(id);
    setSelectedBranchId(cleanId);
    if (cleanId) {
      localStorage.setItem('athiveera_selected_branch', cleanId);
    } else {
      localStorage.setItem('athiveera_selected_branch', '');
    }
    localStorage.setItem('athiveera_branch_explicit', 'true');

    // Instantly invalidate all TanStack query caches so every active page refetches real-time without a refresh
    queryClient.invalidateQueries();
  };

  const selectedBranch = selectedBranchId
    ? (branches.find(b => b._id === selectedBranchId) ||
      (!isAdmin && user?.branch && typeof user.branch === 'object' && extractBranchId(user.branch) === selectedBranchId ? (user.branch as any) : null))
    : null;

  // Branch Admin viewing another branch or all branches is strictly READ-ONLY (Branch Manager is locked to assigned branch)
  const isReadOnlyBranch = isBranchAdmin && Boolean(!selectedBranchId || selectedBranchId !== staffBranchId);

  return (
    <BranchContext.Provider value={{
      branches,
      selectedBranchId,
      setSelectedBranchId: handleSetSelectedBranch,
      selectedBranch,
      refreshBranches: loadBranches,
      canSwitchBranch,
      isReadOnlyBranch
    }}>
      {children}
    </BranchContext.Provider>
  );
};

export const useBranch = () => {
  const ctx = useContext(BranchContext);
  if (!ctx) throw new Error('useBranch must be used within a BranchProvider');
  return ctx;
};
