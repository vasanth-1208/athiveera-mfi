import React, { useState } from 'react';
import { NavLink, useLocation } from 'react-router-dom';
import { 
  LayoutDashboard, 
  Users, 
  FolderTree, 
  HandCoins, 
  Coins, 
  Clock,
  AlertCircle, 
  AlertTriangle,
  BookOpen, 
  TrendingDown, 
  ArrowLeftRight, 
  FileSpreadsheet, 
  Building2, 
  UserCheck, 
  LogOut, 
  ClipboardList, 
  Sliders, 
  Database,
  ChevronDown,
  ChevronRight,
  X
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { useBranch } from '../context/BranchContext';
import { useSidebar } from '../context/SidebarContext';
import { hasPageAccess } from '../utils/permissions';

export const Sidebar: React.FC = () => {
  const { user, logout } = useAuth();
  const { selectedBranchId } = useBranch();
  const { isCollapsed, toggleSidebar, isMobileOpen, closeMobile } = useSidebar();
  const location = useLocation();
  const canSeePage = (key: string) => hasPageAccess(user, key, selectedBranchId);

  // Accordion state: expanded by default so finance, ledger, and master db are readily visible

  const [isFinanceOpen, setIsFinanceOpen] = useState(true);
  const [isAdminOpen, setIsAdminOpen] = useState(true);

  const navItemClass = ({ isActive }: { isActive: boolean }) =>
    `flex items-center ${isCollapsed ? 'justify-center px-0' : 'gap-3 px-3.5'} py-2.5 rounded-xl text-xs font-semibold transition cursor-pointer ${
      isActive
        ? 'bg-gradient-to-r from-amber-600 via-amber-500 to-yellow-600 text-stone-950 font-bold shadow-md shadow-amber-900/30'
        : 'text-stone-300 hover:text-amber-200 hover:bg-[#251b14]'
    }`;

  const handleNavClick = () => {
    closeMobile();
  };

  return (
    <>
      {/* Mobile Backdrop Overlay */}
      {isMobileOpen && (
        <div
          onClick={closeMobile}
          className="fixed inset-0 bg-black/70 z-40 md:hidden"
          aria-hidden="true"
        />
      )}

      <aside
        className={`fixed inset-y-0 left-0 z-50 md:static transform-gpu ${
          isMobileOpen ? 'translate-x-0' : '-translate-x-full md:translate-x-0'
        } ${
          isCollapsed ? 'md:w-18' : 'w-72 md:w-64'
        } bg-[#18120e] border-r border-amber-950/60 flex flex-col h-screen select-none no-print transition-transform md:transition-all duration-150 ease-out shrink-0 shadow-2xl md:shadow-none`}
      >
        {/* Brand Header */}
        <div
          className={`h-16 flex items-center ${
            isCollapsed ? 'justify-center py-2 px-1' : 'px-4'
          } border-b border-amber-950/80 bg-[#140e0a] transition-all justify-between`}
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <div
              onClick={isCollapsed ? toggleSidebar : undefined}
              className={`h-9 w-9 flex items-center justify-center p-1 bg-[#251b14] rounded-xl border border-amber-800/40 shadow-inner shrink-0 ${
                isCollapsed ? 'cursor-pointer hover:border-amber-500/60 transition' : ''
              }`}
              title={isCollapsed ? 'Click to expand sidebar' : 'Athiveera MFI'}
            >
              <img src="/logo.png" alt="Athiveera Logo" className="h-7 w-auto object-contain" />
            </div>

            {!isCollapsed && (
              <div className="min-w-0">
                <h1 className="text-amber-50 font-black text-sm tracking-tight leading-none truncate">Athiveera MFI</h1>
                <p className="text-[10px] text-amber-400/80 font-medium mt-0.5 uppercase tracking-wider">Core Banking</p>
              </div>
            )}
          </div>

          {/* Mobile Close Button */}
          <button
            type="button"
            onClick={closeMobile}
            className="md:hidden p-1.5 rounded-lg text-stone-400 hover:text-white hover:bg-stone-800 transition cursor-pointer"
            title="Close navigation"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Navigation Links */}
        <div className="flex-1 overflow-y-auto px-2 py-4 space-y-6">
          {/* Operations Section */}
          <div>
            {!isCollapsed ? (
              <p className="px-3 text-[10px] font-bold text-amber-500/70 uppercase tracking-wider mb-2">Operations</p>
            ) : (
              <div className="h-px bg-amber-950/70 my-2 mx-1" />
            )}
            <nav className="space-y-1">
              {canSeePage('dashboard') && (
                <NavLink to="/" onClick={handleNavClick} className={navItemClass} title="Dashboard">
                  <LayoutDashboard className="w-4 h-4 shrink-0" />
                  {!isCollapsed && <span>Dashboard</span>}
                </NavLink>
              )}
              {canSeePage('customers') && (
                <NavLink to="/customers" onClick={handleNavClick} className={navItemClass} title="Customers">
                  <Users className="w-4 h-4 shrink-0" />
                  {!isCollapsed && <span>Customers</span>}
                </NavLink>
              )}
              {canSeePage('groups') && (
                <NavLink to="/groups" onClick={handleNavClick} className={navItemClass} title="Groups & Routes">
                  <FolderTree className="w-4 h-4 shrink-0" />
                  {!isCollapsed && <span>Groups & Routes</span>}
                </NavLink>
              )}
              {canSeePage('enquiries') && (
                <NavLink to="/enquiries" onClick={handleNavClick} className={navItemClass} title="Loan Enquiry">
                  <ClipboardList className="w-4 h-4 shrink-0" />
                  {!isCollapsed && <span>Loan Enquiry</span>}
                </NavLink>
              )}
              {canSeePage('loans') && (
                <NavLink to="/loans" onClick={handleNavClick} className={navItemClass} title="Loans & Applications">
                  <HandCoins className="w-4 h-4 shrink-0" />
                  {!isCollapsed && <span>Loans & Applications</span>}
                </NavLink>
              )}
              {canSeePage('loan-tiers') && (
                <NavLink to="/loan-tiers" onClick={handleNavClick} className={navItemClass} title="Loan Tiers & Slabs">
                  <Sliders className="w-4 h-4 shrink-0" />
                  {!isCollapsed && <span>Loan Tiers & Slabs</span>}
                </NavLink>
              )}
              {canSeePage('collections') && (
                <NavLink to="/collections" onClick={handleNavClick} className={navItemClass} title="Collections">
                  <Coins className="w-4 h-4 shrink-0" />
                  {!isCollapsed && <span>Collections</span>}
                </NavLink>
              )}
              {canSeePage('pending') && (
                <NavLink to="/pending" onClick={handleNavClick} className={navItemClass} title="Pending">
                  <Clock className="w-4 h-4 shrink-0" />
                  {!isCollapsed && <span>Pending</span>}
                </NavLink>
              )}
              {canSeePage('overdue') && (
                <NavLink to="/overdue" onClick={handleNavClick} className={navItemClass} title="Overdue">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  {!isCollapsed && <span>Overdue</span>}
                </NavLink>
              )}
              {canSeePage('bad-debts') && (
                <NavLink to="/bad-debts" onClick={handleNavClick} className={navItemClass} title="Bad Debts">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  {!isCollapsed && <span>Bad Debts</span>}
                </NavLink>
              )}
            </nav>
          </div>

          {/* Finance Section */}
          {(canSeePage('cashbook') || canSeePage('expenses') || canSeePage('transfers') || canSeePage('reports')) && (
            <div>
              {!isCollapsed ? (
                <button
                  type="button"
                  onClick={() => setIsFinanceOpen(!isFinanceOpen)}
                  className="w-full flex items-center justify-between px-3 py-1.5 text-[10px] font-bold text-amber-500/70 hover:text-amber-300 uppercase tracking-wider mb-1 cursor-pointer transition rounded-lg hover:bg-[#221812]"
                >
                  <span>Finance & Ledger</span>
                  {isFinanceOpen ? (
                    <ChevronDown className="w-3.5 h-3.5 text-amber-400" />
                  ) : (
                    <ChevronRight className="w-3.5 h-3.5 text-stone-500" />
                  )}
                </button>
              ) : (
                <div className="h-px bg-amber-950/70 my-2 mx-1" />
              )}
              {(!isCollapsed ? isFinanceOpen : true) && (
                <nav className="space-y-1">
                  {canSeePage('cashbook') && (
                    <NavLink to="/cashbook" onClick={handleNavClick} className={navItemClass} title="Cashbook Ledger">
                      <BookOpen className="w-4 h-4 shrink-0" />
                      {!isCollapsed && <span>Cashbook Ledger</span>}
                    </NavLink>
                  )}
                  {canSeePage('expenses') && (
                    <NavLink to="/expenses" onClick={handleNavClick} className={navItemClass} title="Expenses">
                      <TrendingDown className="w-4 h-4 shrink-0" />
                      {!isCollapsed && <span>Expenses</span>}
                    </NavLink>
                  )}
                  {canSeePage('transfers') && (
                    <NavLink to="/transfers" onClick={handleNavClick} className={navItemClass} title="Branch Transfers">
                      <ArrowLeftRight className="w-4 h-4 shrink-0" />
                      {!isCollapsed && <span>Branch Transfers</span>}
                    </NavLink>
                  )}
                  {canSeePage('reports') && (
                    <NavLink to="/reports" onClick={handleNavClick} className={navItemClass} title="Reports & Exports">
                      <FileSpreadsheet className="w-4 h-4 shrink-0" />
                      {!isCollapsed && <span>Reports & Exports</span>}
                    </NavLink>
                  )}
                </nav>
              )}
            </div>
          )}

          {/* Administration Section */}
          {(canSeePage('master-data') || canSeePage('logs') || canSeePage('branches') || canSeePage('staff')) && (
            <div>
              {!isCollapsed ? (
                <button
                  type="button"
                  onClick={() => setIsAdminOpen(!isAdminOpen)}
                  className="w-full flex items-center justify-between px-3 py-1.5 text-[10px] font-bold text-amber-500/70 uppercase tracking-wider mb-1 cursor-pointer transition rounded-lg hover:bg-[#221812] hover:text-amber-300"
                >
                  <span>Administration</span>
                  {isAdminOpen ? (
                    <ChevronDown className="w-3.5 h-3.5 text-amber-400" />
                  ) : (
                    <ChevronRight className="w-3.5 h-3.5 text-stone-500" />
                  )}
                </button>
              ) : (
                <div className="h-px bg-amber-950/70 my-2 mx-1" />
              )}
              {(!isCollapsed ? isAdminOpen : true) && (
                <nav className="space-y-1">
                  {canSeePage('master-data') && (
                    <NavLink to="/master-data" onClick={handleNavClick} className={navItemClass} title="Master DB & Ledger">
                      <Database className="w-4 h-4 shrink-0 text-amber-400" />
                      {!isCollapsed && <span>Master DB & Ledger</span>}
                    </NavLink>
                  )}
                  {canSeePage('logs') && (
                    <NavLink to="/logs" onClick={handleNavClick} className={navItemClass} title="Audit Logs">
                      <ClipboardList className="w-4 h-4 shrink-0 text-amber-400" />
                      {!isCollapsed && <span>Audit Logs</span>}
                    </NavLink>
                  )}
                  {canSeePage('branches') && (
                    <NavLink to="/branches" onClick={handleNavClick} className={navItemClass} title="Branches">
                      <Building2 className="w-4 h-4 shrink-0" />
                      {!isCollapsed && <span>Branches</span>}
                    </NavLink>
                  )}
                  {canSeePage('staff') && (
                    <NavLink to="/users" onClick={handleNavClick} className={navItemClass} title="User Management">
                      <UserCheck className="w-4 h-4 shrink-0" />
                      {!isCollapsed && <span>User Management</span>}
                    </NavLink>
                  )}
                </nav>
              )}
            </div>
          )}
        </div>

        {/* User Footer Profile */}
        <div className="p-2 border-t border-amber-950/80 bg-[#140e0a]">
          {!isCollapsed ? (
            <div className="flex items-center justify-between p-2 rounded-xl bg-[#221812] border border-amber-900/30">
              <div className="flex items-center gap-2.5 overflow-hidden">
                <div className="w-8 h-8 rounded-lg bg-gradient-to-tr from-amber-600 to-yellow-500 flex items-center justify-center text-stone-950 font-black text-xs shrink-0 shadow-sm">
                  {user?.name?.charAt(0) || 'U'}
                </div>
                <div className="truncate">
                  <p className="text-xs font-bold text-amber-50 truncate">{user?.name}</p>
                  <p className="text-[10px] text-amber-400/80 uppercase font-mono tracking-tight">
                    {user?.role?.replace('_', ' ')}
                  </p>
                </div>
              </div>
              <button
                onClick={logout}
                title="Log Out"
                className="p-1.5 text-stone-400 hover:text-rose-400 hover:bg-rose-500/10 rounded-lg transition cursor-pointer"
              >
                <LogOut className="w-4 h-4" />
              </button>
            </div>
          ) : (
            <div className="flex flex-col items-center gap-2 py-1">
              <div
                title={`${user?.name || 'User'} (${user?.role?.replace('_', ' ')})`}
                className="w-8 h-8 rounded-lg bg-gradient-to-tr from-amber-600 to-yellow-500 flex items-center justify-center text-stone-950 font-black text-xs shrink-0 shadow-sm"
              >
                {user?.name?.charAt(0) || 'U'}
              </div>
              <button
                onClick={logout}
                title="Log Out"
                className="p-1.5 text-stone-400 hover:text-rose-400 hover:bg-rose-500/10 rounded-lg transition cursor-pointer"
              >
                <LogOut className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
        </div>
      </aside>
    </>
  );
};

export default Sidebar;
