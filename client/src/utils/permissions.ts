import { User, UserRole } from '../types';

export interface PagePermissionDefinition {
  key: string;
  label: string;
  description: string;
  path: string;
  category: 'OPERATIONS' | 'FINANCE' | 'ADMINISTRATION';
  defaultRoles: UserRole[];
}

export const ALL_PAGE_PERMISSIONS: PagePermissionDefinition[] = [
  // Operations Category
  {
    key: 'dashboard',
    label: 'Dashboard',
    description: 'Executive financial metrics, vault cash & portfolio charts',
    path: '/',
    category: 'OPERATIONS',
    defaultRoles: ['MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER']
  },
  {
    key: 'customers',
    label: 'Customers Directory',
    description: 'Borrower KYC files, phone numbers, Aadhaar and smart cards',
    path: '/customers',
    category: 'OPERATIONS',
    defaultRoles: ['MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER']
  },
  {
    key: 'groups',
    label: 'Groups & Routes',
    description: 'Borrower groups, centers, route days and staff assignments',
    path: '/groups',
    category: 'OPERATIONS',
    defaultRoles: ['MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER', 'COLLECTION_STAFF']
  },
  {
    key: 'enquiries',
    label: 'Loan Enquiries',
    description: 'Field applicant verification and multi-member KYC checklist',
    path: '/enquiries',
    category: 'OPERATIONS',
    defaultRoles: ['MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER', 'COLLECTION_STAFF']
  },
  {
    key: 'loans',
    label: 'Loans & Applications',
    description: 'Formal loan creation, approvals, slab amortization & schedule',
    path: '/loans',
    category: 'OPERATIONS',
    defaultRoles: ['MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER']
  },
  {
    key: 'loan-tiers',
    label: 'Loan Tiers & Slabs',
    description: 'Product templates, slab breakdowns and interest configurations',
    path: '/loan-tiers',
    category: 'OPERATIONS',
    defaultRoles: ['MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER']
  },
  {
    key: 'collections',
    label: 'Daily Collections',
    description: 'Daily and weekly collection sheet, mark paid & partial repayments',
    path: '/collections',
    category: 'OPERATIONS',
    defaultRoles: ['MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER', 'COLLECTION_STAFF']
  },
  {
    key: 'pending',
    label: 'Overdue & Bad Debts',
    description: 'Pending borrower follow-ups, delinquent tracking and overdue records',
    path: '/pending',
    category: 'OPERATIONS',
    defaultRoles: ['MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER']
  },

  // Finance & Ledger Category
  {
    key: 'cashbook',
    label: 'Cashbook & General Ledger',
    description: 'Double-entry vault journal, daily receipts, payments & tally',
    path: '/cashbook',
    category: 'FINANCE',
    defaultRoles: ['MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER']
  },
  {
    key: 'expenses',
    label: 'Operating Expenses',
    description: 'Branch expense register, voucher numbers, bills & travel allowance',
    path: '/expenses',
    category: 'FINANCE',
    defaultRoles: ['MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER']
  },
  {
    key: 'transfers',
    label: 'Branch Transfers',
    description: 'Inter-branch cash settlement and liquidity movements',
    path: '/transfers',
    category: 'FINANCE',
    defaultRoles: ['MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER']
  },
  {
    key: 'reports',
    label: 'Reports & Audits',
    description: 'Daily, Weekly, Monthly financial sheets, P&L and Excel exports',
    path: '/reports',
    category: 'FINANCE',
    defaultRoles: ['MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER']
  },

  // Administration Category
  {
    key: 'master-data',
    label: 'Master Database Inspection',
    description: 'Global database records, deduplication, inline editor and schedule realign',
    path: '/master-data',
    category: 'ADMINISTRATION',
    defaultRoles: ['MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER']
  },
  {
    key: 'branches',
    label: 'Branch Management',
    description: 'Configure branch offices, codes, addresses and contact numbers',
    path: '/branches',
    category: 'ADMINISTRATION',
    defaultRoles: ['MAIN_ADMIN']
  },
  {
    key: 'staff',
    label: 'Staff & User Management',
    description: 'Staff accounts, password resets and per-user page permissions',
    path: '/staff',
    category: 'ADMINISTRATION',
    defaultRoles: ['MAIN_ADMIN', 'BRANCH_ADMIN', 'BRANCH_MANAGER']
  }
];

export function getDefaultPagesForRole(role: UserRole): string[] {
  return ALL_PAGE_PERMISSIONS.filter(p => p.defaultRoles.includes(role)).map(p => p.key);
}

export function hasPageAccess(user: User | null | undefined, pageKey: string): boolean {
  if (!user) return false;

  // BRANCH_ADMIN and BRANCH_MANAGER can never access global branches or legacy import
  if ((user.role === 'BRANCH_ADMIN' || user.role === 'BRANCH_MANAGER') && (pageKey === 'branches' || pageKey === 'import')) {
    return false;
  }

  // If user has custom allowedPages array configured, strictly enforce them
  if (Array.isArray(user.allowedPages) && user.allowedPages.length > 0) {
    if (user.role === 'MAIN_ADMIN' && (pageKey === 'staff' || pageKey === 'branches')) {
      return true;
    }
    return user.allowedPages.includes(pageKey);
  }

  // Branch Admin & Branch Manager default access (when no custom allowedPages are configured)
  if (user.role === 'BRANCH_ADMIN' || user.role === 'BRANCH_MANAGER') {
    return true;
  }

  // Fallback to role-based default permissions when allowedPages is not yet configured
  if (user.role === 'MAIN_ADMIN') return true;

  const pageDef = ALL_PAGE_PERMISSIONS.find(p => p.key === pageKey);
  if (!pageDef) return false;
  return pageDef.defaultRoles.includes(user.role);
}
