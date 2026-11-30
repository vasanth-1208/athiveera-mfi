import React, { useRef, useState, useCallback } from 'react';
import { Outlet } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { RefreshCw, Eye } from 'lucide-react';
import { Sidebar } from './Sidebar';
import { Navbar } from './Navbar';
import { MobileBottomNav } from './MobileBottomNav';
import { useBranch } from '../context/BranchContext';
import { useAuth } from '../context/AuthContext';
import { withForceRefresh } from '../services/api';
import { syncOfflineOutbox } from '../utils/offlineSync';

export const Layout: React.FC = () => {
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const { isReadOnlyBranch, selectedBranch, selectedBranchId, refreshBranches } = useBranch();
  const mainRef = useRef<HTMLElement | null>(null);
  const [pullDistance, setPullDistance] = useState(0);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const touchStartY = useRef<number | null>(null);
  const isPulling = useRef(false);

  const handleRefresh = useCallback(async () => {
    setIsRefreshing(true);
    try {
      if (navigator.onLine && user?.role === 'COLLECTION_STAFF') {
        await syncOfflineOutbox(queryClient, {
          userId: String(user._id || user.id || ''),
          branchId: selectedBranchId || String(user.branchId || '')
        });
      }
      refreshBranches();
      // Invalidate all queries while bypassing short server TTL caches so active screens reload live data
      await withForceRefresh(() => queryClient.invalidateQueries());

      // Check for PWA service worker updates
      if ('serviceWorker' in navigator) {
        const reg = await navigator.serviceWorker.getRegistration();
        if (reg) {
          await reg.update();
        }
      }
    } catch (err) {
      console.warn('Pull-to-refresh notice:', err);
    } finally {
      setTimeout(() => {
        setIsRefreshing(false);
        setPullDistance(0);
      }, 500);
    }
  }, [queryClient, refreshBranches, selectedBranchId, user]);

  const handleTouchStart = (e: React.TouchEvent) => {
    if (!mainRef.current || isRefreshing) return;
    // Only engage pull-down if user is at the top of the container
    if (mainRef.current.scrollTop <= 2) {
      touchStartY.current = e.touches[0].clientY;
      isPulling.current = true;
    } else {
      isPulling.current = false;
      touchStartY.current = null;
    }
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    if (!isPulling.current || touchStartY.current === null || isRefreshing) return;
    const currentY = e.touches[0].clientY;
    const diff = currentY - touchStartY.current;

    if (diff > 0 && mainRef.current && mainRef.current.scrollTop <= 2) {
      // Natural rubber-band resistance
      const dist = Math.min(Math.pow(diff, 0.85) * 1.5, 80);
      setPullDistance(dist);
    } else {
      setPullDistance(0);
    }
  };

  const handleTouchEnd = () => {
    if (!isPulling.current) return;
    isPulling.current = false;
    touchStartY.current = null;

    if (pullDistance >= 55 && !isRefreshing) {
      handleRefresh();
    } else {
      setPullDistance(0);
    }
  };

  return (
    <div className="flex h-screen bg-[#fbf9f5] dark:bg-[#120e0b] text-stone-900 dark:text-stone-100 overflow-hidden font-sans transition-colors duration-200">
      <Sidebar />
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden relative">
        <Navbar />
        <main
          ref={mainRef}
          onTouchStart={handleTouchStart}
          onTouchMove={handleTouchMove}
          onTouchEnd={handleTouchEnd}
          className="flex-1 overflow-y-auto p-2 sm:p-4 md:p-6 pb-20 md:pb-6 relative overscroll-y-contain"
        >
          {/* Pull-to-refresh drop-down indicator */}
          {(pullDistance > 0 || isRefreshing) && (
            <div
              className="flex items-center justify-center transition-all duration-150 overflow-hidden"
              style={{ height: isRefreshing ? 48 : pullDistance }}
            >
              <div className="flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-[#18120e] text-amber-200 border border-amber-600/40 shadow-lg text-xs font-bold animate-in fade-in zoom-in-95">
                <RefreshCw
                  className={`w-3.5 h-3.5 text-amber-400 ${isRefreshing ? 'animate-spin' : ''}`}
                  style={{
                    transform: isRefreshing ? undefined : `rotate(${pullDistance * 4}deg)`
                  }}
                />
                <span className="text-amber-100">
                  {isRefreshing
                    ? 'Refreshing data...'
                    : pullDistance >= 55
                    ? 'Release to refresh'
                    : 'Pull down to refresh'}
                </span>
              </div>
            </div>
          )}

          <div className="max-w-7xl mx-auto space-y-4 sm:space-y-6">
            {isReadOnlyBranch && (
              <div className="p-3.5 sm:p-4 rounded-2xl bg-gradient-to-r from-amber-500/15 via-amber-500/10 to-yellow-500/15 border border-amber-500/30 dark:border-amber-600/40 text-amber-950 dark:text-amber-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-sm backdrop-blur-xs">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-8 h-8 rounded-xl bg-amber-500/20 dark:bg-amber-400/15 border border-amber-500/30 flex items-center justify-center shrink-0">
                    <Eye className="w-4 h-4 text-amber-700 dark:text-amber-400" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-[10px] font-black uppercase tracking-wider px-2 py-0.5 rounded-full bg-amber-200/90 text-amber-950 dark:bg-amber-900/80 dark:text-amber-200 border border-amber-300 dark:border-amber-700/60 shrink-0">
                        Cross-Branch Inspection
                      </span>
                      <span className="text-xs font-bold truncate text-stone-900 dark:text-stone-100">
                        Inspecting: <strong className="underline decoration-amber-500/50">{selectedBranch?.name || 'Another Branch'}</strong>
                      </span>
                    </div>
                    <p className="text-[11px] text-amber-900/80 dark:text-amber-300/80 mt-0.5 leading-snug">
                      Read-only mode active. You can review all records, tables, and reports. Inline cell editing, record creations, and deletions are disabled outside your assigned branch.
                    </p>
                  </div>
                </div>
                <div className="shrink-0 flex items-center gap-2 self-end sm:self-center">
                  <span className="px-2.5 py-1 rounded-xl text-[10px] font-black uppercase tracking-wider bg-amber-500/20 dark:bg-amber-500/30 text-amber-900 dark:text-amber-200 border border-amber-500/30">
                    Read-Only
                  </span>
                </div>
              </div>
            )}
            <Outlet />
          </div>
        </main>
        <MobileBottomNav />
      </div>
    </div>
  );
};
