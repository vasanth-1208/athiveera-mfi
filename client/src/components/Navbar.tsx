import React, { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { Building2, Calendar, ShieldCheck, User as UserIcon, PanelLeftClose, PanelLeftOpen, Sun, Moon, Menu, LogOut, RotateCw, WifiOff, CloudUpload, AlertTriangle } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { useAuth } from '../context/AuthContext';
import { useBranch } from '../context/BranchContext';
import { useSidebar } from '../context/SidebarContext';
import { useTheme } from '../context/ThemeContext';
import { getOutboxItems, OUTBOX_CHANGED_EVENT } from '../utils/offlineDb';
import { syncOfflineOutbox } from '../utils/offlineSync';
import { withForceRefresh } from '../services/api';

export const Navbar: React.FC = () => {
  const queryClient = useQueryClient();
  const { user, logout, isOnline } = useAuth();
  const { branches, selectedBranchId, setSelectedBranchId, selectedBranch, refreshBranches, canSwitchBranch, isReadOnlyBranch } = useBranch();
  const { isCollapsed, toggleSidebar, toggleMobile } = useSidebar();
  const { isDark, toggleTheme } = useTheme();
  const [isManualRefreshing, setIsManualRefreshing] = useState(false);
  const [outboxCounts, setOutboxCounts] = useState<{ pending: number; conflict: number }>({ pending: 0, conflict: 0 });

  useEffect(() => {
    const refreshCounts = async () => {
      if (!user) {
        setOutboxCounts({ pending: 0, conflict: 0 });
        return;
      }
      const userId = String(user._id || user.id || '');
      const items = await getOutboxItems(userId);
      const pending = items.filter((i) => i.status === 'PENDING' || i.status === 'SYNCING' || i.status === 'FAILED').length;
      const conflict = items.filter((i) => i.status === 'CONFLICT').length;
      setOutboxCounts({ pending, conflict });
    };

    void refreshCounts();
    window.addEventListener(OUTBOX_CHANGED_EVENT, refreshCounts);
    return () => window.removeEventListener(OUTBOX_CHANGED_EVENT, refreshCounts);
  }, [user]);

  const handleSafeLogout = async () => {
    if (user) {
      const userId = String(user._id || user.id || '');
      const items = await getOutboxItems(userId);
      if (items.length > 0) {
        const confirmed = window.confirm(
          `⚠️ You have ${items.length} offline collection(s) waiting to sync to the server.\n\nYour records stay safely saved on this device, but you should connect to internet and sync first.\n\nLog out anyway?`
        );
        if (!confirmed) return;
      }
    }
    logout();
  };

  const handleManualRefresh = async () => {
    setIsManualRefreshing(true);
    try {
      if (navigator.onLine && user?.role === 'COLLECTION_STAFF') {
        await syncOfflineOutbox(queryClient, {
          userId: String(user._id || user.id || ''),
          branchId: selectedBranchId || String(user.branchId || '')
        });
      }
      refreshBranches();
      await withForceRefresh(() => queryClient.invalidateQueries());
      if ('serviceWorker' in navigator) {
        const reg = await navigator.serviceWorker.getRegistration();
        if (reg) await reg.update();
      }
    } catch (err) {
      console.warn('Manual refresh notice:', err);
    } finally {
      setTimeout(() => setIsManualRefreshing(false), 600);
    }
  };

  const todayStr = new Date().toLocaleDateString('en-IN', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric'
  });

  const todayWeekday = ['SUNDAY', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY'][new Date().getDay()];

  return (
    <header className="h-16 bg-[#fffdfa] dark:bg-[#18120e] border-b border-[#ece3d4] dark:border-[#382d24] px-2.5 sm:px-6 flex items-center justify-between no-print z-10 sticky top-0 shadow-xs transition-colors duration-200">
      <div className="flex items-center gap-1.5 sm:gap-3 min-w-0">
        {/* Mobile Hamburger Drawer Button */}
        <button
          type="button"
          onClick={toggleMobile}
          title="Open menu"
          className="md:hidden p-2 rounded-xl bg-[#f6f0e4] hover:bg-[#ebdcc4] dark:bg-[#251b14] dark:hover:bg-[#34271e] text-stone-700 dark:text-amber-300 border border-[#ded3be] dark:border-amber-900/50 transition cursor-pointer flex items-center justify-center shrink-0"
          aria-label="Open mobile menu"
        >
          <Menu className="w-5 h-5 text-amber-800 dark:text-amber-400" />
        </button>

        {/* Desktop Sidebar Toggle Button */}
        <button
          type="button"
          onClick={toggleSidebar}
          title={isCollapsed ? 'Expand sidebar' : 'Close / Collapse sidebar'}
          className="hidden md:flex p-2 rounded-xl bg-[#f6f0e4] hover:bg-[#ebdcc4] dark:bg-[#251b14] dark:hover:bg-[#34271e] text-stone-700 dark:text-amber-300 border border-[#ded3be] dark:border-amber-900/50 transition cursor-pointer items-center justify-center shrink-0"
          aria-label={isCollapsed ? 'Expand sidebar' : 'Close sidebar'}
        >
          {isCollapsed ? (
            <PanelLeftOpen className="w-4 h-4 text-amber-700 dark:text-amber-400" />
          ) : (
            <PanelLeftClose className="w-4 h-4 text-stone-600 dark:text-stone-300" />
          )}
        </button>

        {/* Branch Selector */}
        <div className="flex items-center gap-1 sm:gap-2 bg-[#f6f0e4] dark:bg-[#251b14] rounded-xl p-1.5 px-2 sm:px-3 border border-[#ded3be] dark:border-amber-900/40 min-w-0">
          <Building2 className="w-3.5 sm:w-4 h-3.5 sm:h-4 text-amber-700 dark:text-amber-400 shrink-0" />
          <span className="hidden xs:inline text-xs font-bold text-amber-900/80 dark:text-amber-300/80 uppercase tracking-wider shrink-0">Branch:</span>

          {canSwitchBranch ? (
            <div className="flex items-center gap-1.5">
              <select
                value={selectedBranchId}
                onChange={(e) => setSelectedBranchId(e.target.value)}
                className="bg-transparent text-[11px] sm:text-xs font-bold text-stone-800 dark:text-stone-100 focus:outline-none cursor-pointer truncate max-w-[110px] sm:max-w-none"
              >
                <option value="" className="dark:bg-[#1f1610] dark:text-stone-100">All Branches</option>
                {branches.map((b) => (
                  <option key={b._id} value={b._id} className="dark:bg-[#1f1610] dark:text-stone-100">
                    {b.name} ({b.code})
                  </option>
                ))}
              </select>
              {isReadOnlyBranch && (
                <span className="px-1.5 py-0.5 rounded text-[10px] font-black uppercase tracking-wider bg-amber-200 text-amber-950 dark:bg-amber-900/60 dark:text-amber-200 shrink-0 border border-amber-300 dark:border-amber-700/60">
                  Read-Only
                </span>
              )}
            </div>
          ) : (
            <span className="text-[11px] sm:text-xs font-bold text-stone-800 dark:text-stone-100 truncate max-w-[110px] sm:max-w-none">
              {selectedBranch?.name || user?.branch?.name || 'Assigned Branch'}
            </span>
          )}
        </div>

        {/* Date Display */}
        <div className="hidden sm:flex items-center gap-2 text-xs font-semibold text-stone-600 dark:text-stone-300 bg-[#f9f5ed] dark:bg-[#201813] px-3 py-1.5 rounded-xl border border-[#e5dcce] dark:border-[#382d24]">
          <Calendar className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
          <span>{todayStr}</span>
        </div>

        {/* Today's Working Route Quick Shortcut */}
        <Link
          to="/collections"
          className="hidden lg:flex items-center gap-2 text-xs font-black bg-[#251b14] text-amber-300 px-3.5 py-1.5 rounded-xl border border-amber-800/60 shadow-xs hover:bg-[#34271e] transition cursor-pointer"
          title="Open Today's Collection Register"
        >
          <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
          <span className="text-[10px] text-amber-400/80 uppercase tracking-wider font-bold">Today Working:</span>
          <span>{todayWeekday} ROUTE</span>
        </Link>
      </div>

      {/* Right User Bar */}
      <div className="flex items-center gap-1.5 sm:gap-2.5 shrink-0">
        {/* Network & Offline Outbox Status Badges */}
        {!isOnline && (
          <div
            className="flex items-center gap-1 px-2 py-1 rounded-xl bg-amber-100 dark:bg-amber-950/60 border border-amber-300 dark:border-amber-700/60 text-amber-900 dark:text-amber-300 text-[10px] font-black uppercase tracking-wider shrink-0"
            title="No internet connection — using cached routes"
          >
            <WifiOff className="w-3 h-3 text-amber-700 dark:text-amber-400" />
            <span className="hidden sm:inline">Offline</span>
          </div>
        )}

        {outboxCounts.conflict > 0 && (
          <Link
            to="/collections"
            className="flex items-center gap-1 px-2 py-1 rounded-xl bg-rose-100 dark:bg-rose-950/60 border border-rose-300 dark:border-rose-700/60 text-rose-800 dark:text-rose-300 text-[10px] font-black shrink-0"
            title="Collection sync conflicts need review"
          >
            <AlertTriangle className="w-3 h-3" />
            <span>{outboxCounts.conflict} Review</span>
          </Link>
        )}

        {outboxCounts.pending > 0 && (
          <Link
            to="/collections"
            className="flex items-center gap-1 px-2 py-1 rounded-xl bg-sky-100 dark:bg-sky-950/60 border border-sky-300 dark:border-sky-700/60 text-sky-900 dark:text-sky-300 text-[10px] font-black shrink-0"
            title="Offline collections queued for sync"
          >
            <CloudUpload className="w-3 h-3" />
            <span>{outboxCounts.pending} Queued</span>
          </Link>
        )}

        {/* Quick Refresh Button */}
        <button
          type="button"
          onClick={handleManualRefresh}
          title="Refresh Application & Live Data"
          className="p-2 rounded-xl bg-[#f6f0e4] hover:bg-[#ebdcc4] dark:bg-[#251b14] dark:hover:bg-[#34271e] text-stone-700 dark:text-emerald-400 border border-[#ded3be] dark:border-amber-800/60 shadow-xs transition cursor-pointer flex items-center justify-center shrink-0"
          aria-label="Refresh Data"
        >
          <RotateCw className={`w-4 h-4 text-amber-700 dark:text-amber-400 ${isManualRefreshing ? 'animate-spin' : ''}`} />
        </button>

        {/* Dark Theme Toggle Button */}
        <button
          type="button"
          onClick={toggleTheme}
          title={isDark ? 'Switch to Light Theme' : 'Switch to Dark Theme'}
          aria-label={isDark ? 'Switch to Light Theme' : 'Switch to Dark Theme'}
          className="p-2 rounded-xl bg-[#f6f0e4] hover:bg-[#ebdcc4] dark:bg-[#251b14] dark:hover:bg-[#34271e] text-stone-700 dark:text-amber-300 border border-[#ded3be] dark:border-amber-800/60 shadow-xs transition cursor-pointer flex items-center justify-center shrink-0"
        >
          {isDark ? (
            <Sun className="w-4 h-4 text-amber-400 animate-spin-slow" />
          ) : (
            <Moon className="w-4 h-4 text-stone-700 hover:text-amber-900" />
          )}
        </button>

        {/* Log Out Button (Left of user name / between theme changer and user) */}
        <button
          type="button"
          onClick={handleSafeLogout}
          title="Log Out"
          className="p-2 rounded-xl bg-[#f6f0e4] hover:bg-rose-500/10 hover:text-rose-600 dark:bg-[#251b14] dark:hover:bg-rose-500/15 text-stone-600 dark:text-stone-300 border border-[#ded3be] dark:border-amber-900/50 shadow-xs transition cursor-pointer flex items-center justify-center shrink-0"
          aria-label="Log Out"
        >
          <LogOut className="w-4 h-4 text-stone-600 dark:text-stone-300 hover:text-rose-600 dark:hover:text-rose-400" />
        </button>

        {/* User Info (Name, Role, Avatar) */}
        <div className="flex items-center gap-2 sm:gap-2.5">
          <div className="text-right hidden md:block">
            <p className="text-xs font-bold text-stone-900 dark:text-stone-100">{user?.name}</p>
            <div className="flex items-center gap-1.5 justify-end">
              <ShieldCheck className="w-3 h-3 text-amber-600 dark:text-amber-400" />
              <span className="text-[11px] text-amber-800/80 dark:text-amber-300 font-semibold">
                {user?.role === 'MAIN_ADMIN' ? 'Main Administrator' : user?.role === 'BRANCH_ADMIN' ? 'Branch Admin' : user?.role === 'BRANCH_MANAGER' ? 'Branch Manager' : 'Collection Staff'}
              </span>
            </div>
          </div>
          <div className="w-8 sm:w-9 h-8 sm:h-9 rounded-xl bg-gradient-to-tr from-amber-600 via-amber-500 to-yellow-500 flex items-center justify-center text-stone-950 text-xs sm:text-sm font-black shadow-sm border border-amber-400/40 shrink-0">
            {user?.name?.charAt(0) || <UserIcon className="w-4 h-4" />}
          </div>
        </div>
      </div>
    </header>
  );
};
