import React from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthProvider, useAuth } from './context/AuthContext';
import { BranchProvider } from './context/BranchContext';
import { SidebarProvider } from './context/SidebarContext';
import { ThemeProvider } from './context/ThemeContext';
import { PwaProvider } from './context/PwaContext';
import { Layout } from './components/Layout';
import { hasPageAccess } from './utils/permissions';

import { Login } from './pages/Login';
import { Dashboard } from './pages/Dashboard';
import { Customers } from './pages/Customers';
import { CustomerDetail } from './pages/CustomerDetail';
import { Groups } from './pages/Groups';
import { GroupDetail } from './pages/GroupDetail';
import { Loans } from './pages/Loans';
import { LoanDetail } from './pages/LoanDetail';
import { LoanEnquiries } from './pages/LoanEnquiries';
import { LoanTiers } from './pages/LoanTiers';
import { MasterData } from './pages/MasterData';
import { Collections } from './pages/Collections';
import { Pending } from './pages/Pending';
import { Cashbook } from './pages/Cashbook';
import { Expenses } from './pages/Expenses';
import { Transfers } from './pages/Transfers';
import { Reports } from './pages/Reports';
import { Branches } from './pages/Branches';
import { Staff } from './pages/Staff';
import { ImportMigration } from './pages/ImportMigration';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchOnWindowFocus: false,
      staleTime: 30 * 1000, // 30s cache - instant 0ms tab switches!
      gcTime: 5 * 60 * 1000,
      retry: 1
    }
  }
});

const PublicOnlyRoute: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { token, user, loading } = useAuth();

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-screen bg-[#120e0b] text-amber-200 text-xs">
        Loading Athiveera MFI system...
      </div>
    );
  }

  if (token && user) {
    return <Navigate to={user.role === 'COLLECTION_STAFF' ? '/collections' : '/'} replace />;
  }

  return <>{children}</>;
};

const ProtectedRoute: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { token, loading } = useAuth();

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-screen bg-stone-950 text-amber-200 text-xs">
        Loading Athiveera MFI system...
      </div>
    );
  }

  if (!token) {
    return <Navigate to="/login" replace />;
  }

  return <>{children}</>;
};

const PermissionRoute: React.FC<{
  pageKey: string;
  children: React.ReactNode;
}> = ({ pageKey, children }) => {
  const { user } = useAuth();
  if (!hasPageAccess(user, pageKey)) {
    const fallback = hasPageAccess(user, 'collections')
      ? '/collections'
      : hasPageAccess(user, 'groups')
      ? '/groups'
      : '/';
    return <Navigate to={fallback} replace />;
  }
  return <>{children}</>;
};

const RoleRoute: React.FC<{
  allowedRoles: Array<'MAIN_ADMIN' | 'BRANCH_MANAGER' | 'COLLECTION_STAFF'>;
  children: React.ReactNode;
}> = ({ allowedRoles, children }) => {
  const { user } = useAuth();
  if (user && !allowedRoles.includes(user.role)) {
    return <Navigate to={user.role === 'COLLECTION_STAFF' ? '/collections' : '/'} replace />;
  }
  return <>{children}</>;
};

const HomeOrRedirect: React.FC = () => {
  const { user } = useAuth();
  if (!hasPageAccess(user, 'dashboard')) {
    const fallback = hasPageAccess(user, 'collections')
      ? '/collections'
      : hasPageAccess(user, 'groups')
      ? '/groups'
      : '/login';
    return <Navigate to={fallback} replace />;
  }
  return <Dashboard />;
};

export const App: React.FC = () => {
  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <AuthProvider>
          <BranchProvider>
            <PwaProvider>
              <SidebarProvider>
                <BrowserRouter>
              <Routes>
              <Route path="/login" element={<PublicOnlyRoute><Login /></PublicOnlyRoute>} />

              <Route
                path="/"
                element={
                  <ProtectedRoute>
                    <Layout />
                  </ProtectedRoute>
                }
              >
                <Route index element={<HomeOrRedirect />} />
                <Route path="customers" element={<PermissionRoute pageKey="customers"><Customers /></PermissionRoute>} />
                <Route path="customers/:id" element={<PermissionRoute pageKey="customers"><CustomerDetail /></PermissionRoute>} />
                <Route path="groups" element={<PermissionRoute pageKey="groups"><Groups /></PermissionRoute>} />
                <Route path="groups/:id" element={<PermissionRoute pageKey="groups"><GroupDetail /></PermissionRoute>} />
                <Route path="enquiries" element={<PermissionRoute pageKey="enquiries"><LoanEnquiries /></PermissionRoute>} />
                <Route path="loans" element={<PermissionRoute pageKey="loans"><Loans /></PermissionRoute>} />
                <Route path="loans/:id" element={<PermissionRoute pageKey="loans"><LoanDetail /></PermissionRoute>} />
                <Route path="loan-tiers" element={<PermissionRoute pageKey="loan-tiers"><LoanTiers /></PermissionRoute>} />
                <Route path="master-data" element={<PermissionRoute pageKey="master-data"><MasterData /></PermissionRoute>} />
                <Route path="approvals" element={<Navigate to="/loans" replace />} />
                <Route path="collections" element={<PermissionRoute pageKey="collections"><Collections /></PermissionRoute>} />
                <Route path="pending" element={<PermissionRoute pageKey="pending"><Pending /></PermissionRoute>} />
                <Route path="cashbook" element={<PermissionRoute pageKey="cashbook"><Cashbook /></PermissionRoute>} />
                <Route path="expenses" element={<PermissionRoute pageKey="expenses"><Expenses /></PermissionRoute>} />
                <Route path="transfers" element={<PermissionRoute pageKey="transfers"><Transfers /></PermissionRoute>} />
                <Route path="reports" element={<PermissionRoute pageKey="reports"><Reports /></PermissionRoute>} />
                <Route path="branches" element={<PermissionRoute pageKey="branches"><Branches /></PermissionRoute>} />
                <Route path="staff" element={<PermissionRoute pageKey="staff"><Staff /></PermissionRoute>} />
                <Route path="users" element={<PermissionRoute pageKey="staff"><Staff /></PermissionRoute>} />
                <Route path="import" element={<PermissionRoute pageKey="import"><ImportMigration /></PermissionRoute>} />
                <Route path="audit" element={<Navigate to="/" replace />} />
                <Route path="settings" element={<Navigate to="/" replace />} />
                <Route path="*" element={<Navigate to="/" replace />} />
              </Route>
            </Routes>
          </BrowserRouter>
              </SidebarProvider>
            </PwaProvider>
          </BranchProvider>
        </AuthProvider>
      </ThemeProvider>
    </QueryClientProvider>
  );
};


export default App;
