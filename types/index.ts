// ==========================================
// OCTAL ERP - CORE TYPE DEFINITIONS
// ==========================================

export type AdminRole =
  | "super_admin"
  | "admin"
  | "instructor"
  | "pro"
  | "receptionist"
  | "accountant"
  | "staff"
  | "engineer"
  | "editor"
  | "moderator"
  | "viewer"
  | "custom";

export type PermissionLevel = "none" | "read" | "write";

export type AppModule =
  | "dashboard"
  | "academic"
  | "students"
  | "payments"
  | "commissions"
  | "staff"
  | "payroll"
  | "expenses"
  | "finance"
  | "reports"
  | "admins"
  | "activity_logs"
  | "settings";

export type ModulePermissions = Record<AppModule, PermissionLevel>;

export type GranularPermissionKey =
  | "academic_manage"
  | "student_admit"
  | "student_view"
  | "payment_record"
  | "payment_verify"
  | "commission_configure"
  | "commission_settle"
  | "staff_manage"
  | "payroll_generate"
  | "payroll_disburse"
  | "payroll_view_confidential"
  | "expense_record"
  | "expense_approve"
  | "account_manage"
  | "report_view"
  | "user_manage"
  | "setting_manage";

export type GranularPermissions = Partial<
  Record<GranularPermissionKey, boolean>
>;

export interface IAdminUser {
  _id: string;
  email: string;
  name?: string;
  role: AdminRole;
  employeeId?: string;
  assignedCashDrawerId?: string;
  permissions?: Partial<ModulePermissions>;
  granularPermissions?: GranularPermissions;
  isActive: boolean;
  createdAt: Date | string;
  updatedAt?: Date | string;
}

export type Admin = IAdminUser;

// ==========================================
// ACADEMIC MANAGEMENT TYPES
// ==========================================

export interface ICourse {
  _id: string;
  title: string;
  code: string;
  description?: string;
  durationMonths: number;
  defaultFee: number;
  instructors: Array<IEmployee | string>;
  isActive: boolean;
  createdAt?: Date | string;
  updatedAt?: Date | string;
}

export type BatchStatus = "Upcoming" | "Ongoing" | "Completed" | "Cancelled";
export type BatchFinancialStatus = "Open" | "Settling" | "Settled";

export interface IBatch {
  _id: string;
  batchCode: string;
  batchName: string;
  course: ICourse | string;
  feeType?: "Paid" | "Free";
  courseType?: "NSDA" | "BTEB" | "Custom";
  registrationAmount?: number;
  instructors: Array<IEmployee | string>;
  startDate: Date | string;
  endDate?: Date | string;
  scheduleDescription?: string;
  maxCapacity: number;
  status: BatchStatus;
  financialStatus: BatchFinancialStatus;
  notes?: string;
  instructorPayoutType?: "none" | "percentage" | "fixed";
  instructorPayoutValue?: number;
  // Computed / aggregated runtime fields
  totalEnrollments?: number;
  totalFreeAdmissions?: number;
  completedFreeAdmissions?: number;
  totalAgreedFees?: number;
  totalCollected?: number;
  totalDue?: number;
  totalCommissionEarned?: number;
  createdAt?: Date | string;
  updatedAt?: Date | string;
}

export interface IFreeBatchAdmission {
  _id: string;
  student: IStudent | string;
  course: ICourse | string;
  batch: IBatch | string;
  status: "Pending" | "Completed";
  admittedBy: { email: string; name?: string; userId?: string };
  completedBy?: { email: string; name?: string; userId?: string; date?: Date | string };
  notes?: string;
  createdAt?: Date | string;
  updatedAt?: Date | string;
}

// ==========================================
// STUDENT & ENROLLMENT TYPES
// ==========================================

export type StudentStatus = "Active" | "Inactive" | "Archived" | "Discount Requested";
export type EnrollmentStatus = "Active" | "Completed" | "Dropped" | "Suspended";

export interface IStudent {
  _id: string;
  studentId: string; // e.g. "WEB-260001" (course code, two-digit year, sequence)
  fullName: string;
  phone: string;
  profileImageUrl?: string;
  email?: string;
  guardianName?: string;
  guardianPhone?: string;
  address?: string;
  notes?: string;
  status: StudentStatus;
  admissionDate: Date | string;
  // Computed summaries
  totalEnrollmentsCount?: number;
  totalPayableSum?: number;
  totalPaidSum?: number;
  totalDueSum?: number;
  // Attached discount request metadata (if status is "Discount Requested")
  discountRequestId?: string;
  requestedDiscount?: number;
  approvedDiscount?: number;
  discountReason?: string;
  requestedCourse?: { _id: string; title: string; code: string; defaultFee: number };
  requestedBatch?: { _id: string; batchName: string; batchCode: string };
  requestedBy?: { email: string; name?: string; role: string };
  createdAt?: Date | string;
  updatedAt?: Date | string;
}

export interface IEnrollment {
  _id: string;
  enrollmentId: string; // e.g. "OCT-ENR-0001"
  student: IStudent | string;
  course: ICourse | string;
  batch: IBatch | string;
  agreedFee: number;
  discount: number;
  registrationFee?: number;
  idCardFee?: number;
  finalPayableAmount: number; // agreedFee - discount
  totalCollectedAmount: number;
  remainingDue: number; // finalPayableAmount - totalCollectedAmount
  status: EnrollmentStatus;
  admittedBy: {
    email: string;
    name?: string;
    userId?: string;
  };
  notes?: string;
  createdAt?: Date | string;
  updatedAt?: Date | string;
}

// ==========================================
// PAYMENT & COLLECTION TYPES
// ==========================================

export type OctalPaymentMethod =
  | "Cash"
  | "Bank Transfer"
  | "bKash"
  | "Nagad"
  | "Rocket"
  | "Card"
  | "Other";

export type PaymentVerificationStatus =
  | "pending_verification"
  | "confirmed"
  | "rejected"
  | "reversed";

export interface IPayment {
  _id: string;
  receiptNo: string; // e.g. "REC-000001"
  enrollment: IEnrollment | string;
  student: IStudent | string;
  batch: IBatch | string;
  amount: number;
  paymentMethod: OctalPaymentMethod;
  transactionRef?: string;
  status: PaymentVerificationStatus;
  paymentDate: Date | string;
  collectedBy: {
    email: string;
    name?: string;
    userId?: string;
  };
  verifiedBy?: {
    email: string;
    name?: string;
    userId?: string;
    date?: Date | string;
  };
  notes?: string;
  createdAt?: Date | string;
  updatedAt?: Date | string;
}

export type PopulatedPayment = IPayment & {
  student?: IStudent;
  enrollment?: IEnrollment & {
    course?: ICourse;
    referrer?: IEmployee;
  };
  batch?: IBatch;
};

// ==========================================
// INSTRUCTOR COMMISSION & SETTLEMENT TYPES
// ==========================================

export interface ICommissionRule {
  _id: string;
  referrer: IEmployee | string;
  course?: ICourse | string; // If null, applies globally to referrer
  percentage: number; // e.g. 20 for 20%
  calculationBasis: "collections" | "enrollment_fee";
  effectiveFrom: Date | string;
  isActive: boolean;
  notes?: string;
  createdAt?: Date | string;
  updatedAt?: Date | string;
}

export type CommissionEntryStatus =
  | "earned"
  | "awaiting_settlement"
  | "approved_payable"
  | "partially_paid"
  | "fully_paid"
  | "adjusted"
  | "disputed";

export interface ICommissionEntry {
  _id: string;
  payment?: IPayment | string;
  enrollment: IEnrollment | string;
  batch: IBatch | string;
  referrer: IEmployee | string;
  collectedAmount: number;
  commissionRate: number;
  payoutType?: "percentage" | "fixed";
  payoutValue?: number;
  batchPayoutKey?: string;
  commissionEarned: number; // (collectedAmount * commissionRate) / 100
  settlementId?: string | null;
  status: CommissionEntryStatus;
  paidAmount: number;
  remainingCommission: number;
  createdAt?: Date | string;
  updatedAt?: Date | string;
}

export type PopulatedCommissionEntry = ICommissionEntry & {
  payment?: IPayment;
  referrer?: IEmployee;
  batch?: IBatch;
  enrollment?: IEnrollment & {
    student?: IStudent;
    course?: ICourse;
  };
};

export type PopulatedCommissionRule = ICommissionRule & {
  referrer?: IEmployee;
  course?: ICourse;
};

export type SettlementStatus = "Draft" | "Submitted" | "Approved" | "Disbursed" | "Cancelled";

export interface ISettlement {
  _id: string;
  settlementNo: string; // e.g. "SET-000001"
  batch: IBatch | string;
  instructor: IEmployee | string;
  periodStart?: Date | string;
  periodEnd?: Date | string;
  eligibleCollectionsCount: number;
  totalEligibleCollections: number;
  grossCommission: number;
  deductions: number;
  netPayable: number;
  paidAmount: number;
  dueAmount: number;
  status: SettlementStatus;
  approvedBy?: {
    email: string;
    name?: string;
    userId?: string;
    date?: Date | string;
  };
  notes?: string;
  createdAt?: Date | string;
  updatedAt?: Date | string;
}

export type PopulatedSettlement = ISettlement & {
  batch?: IBatch;
  instructor?: IEmployee;
};

export interface IBatchSettlementStatement {
  batch: IBatch;
  instructor: IEmployee;
  batchPayoutType: "none" | "percentage" | "fixed";
  batchPayoutValue: number;
  eligibleEntries: PopulatedCommissionEntry[];
  eligibleCollectionsCount: number;
  totalEligibleCollections: number;
  grossCommission: number;
  alreadyPaid: number;
  netPayable: number;
}

export interface IBatchCommissionTracking {
  batchId: string;
  batchCode: string;
  batchName: string;
  status: string;
  courseTitle: string;
  instructorPayoutType: "none" | "percentage" | "fixed";
  instructorPayoutValue: number;
  instructors: Array<{ _id: string; fullName: string; employeeId: string }>;
  totalEnrollments: number;
  totalCollected: number;
  totalCommissionEarned: number;
  totalCommissionPaid: number;
  pendingDue: number;
  settlementsCount: number;
}

export interface IInstructorCommissionTracking {
  instructorId: string;
  fullName: string;
  employeeId: string;
  phone: string;
  email: string;
  designation?: string;
  assignedBatchesCount: number;
  assignedBatches: Array<{ batchId: string; batchName: string; batchCode: string }>;
  totalCollections: number;
  totalCommissionEarned: number;
  totalPaidOut: number;
  pendingDue: number;
  settlementsCount: number;
}

export interface ICommissionTrackingSummary {
  totalEarned: number;
  totalSettled: number;
  totalPaidOut: number;
  totalOutstandingDue: number;
}

export interface ICommissionTrackingData {
  summary: ICommissionTrackingSummary;
  batchTracking: IBatchCommissionTracking[];
  instructorTracking: IInstructorCommissionTracking[];
}

export interface IPayout {
  _id: string;
  payoutNo: string; // e.g. "PO-000001"
  instructor: IEmployee | string;
  settlement?: ISettlement | string;
  batchBreakdown?: Array<{
    batchId: string;
    batchName: string;
    amount: number;
  }>;
  amount: number;
  paymentMethod: OctalPaymentMethod;
  transactionRef?: string;
  accountId?: string; // Reference to Account (Cash/Bank)
  payoutDate: Date | string;
  paidBy: {
    email: string;
    name?: string;
    userId?: string;
  };
  notes?: string;
  createdAt?: Date | string;
  updatedAt?: Date | string;
}

// ==========================================
// STAFF & PAYROLL TYPES
// ==========================================

export type EmployeeDepartment =
  | "Academic"
  | "Administration"
  | "Finance"
  | "Front Desk"
  | "Marketing"
  | "IT"
  | "Support"
  | "Management";

export type EmploymentType = "Full-time" | "Part-time" | "Contract" | "Intern";
export type EmployeeStatus = "Active" | "Inactive" | "On-Leave" | "Terminated";

export interface IEmployee {
  _id: string;
  employeeId: string; // e.g. "OCT-EMP-0001"
  fullName: string;
  email: string;
  phone: string;
  profileImageUrl?: string;
  department: EmployeeDepartment;
  designation: string;
  joiningDate: Date | string;
  employmentType: EmploymentType;
  status: EmployeeStatus;
  basicSalary: number;
  allowances: number;
  deductions: number;
  netSalary: number; // basicSalary + allowances - deductions
  linkedUserId?: string; // Linked Admin / Clerk user ID or email
  isInstructor: boolean;
  notes?: string;
  createdAt?: Date | string;
  updatedAt?: Date | string;
}

export type PayrollObligationStatus =
  | "Pending"
  | "Approved"
  | "Partial"
  | "Settled"
  | "Cancelled";

export interface IPayrollPaymentRecord {
  amount: number;
  paymentDate: Date | string;
  paymentMethod: OctalPaymentMethod;
  transactionRef?: string;
  accountId?: string;
  paidBy: {
    email: string;
    name?: string;
    userId?: string;
  };
  notes?: string;
}

export interface IPayrollObligation {
  _id: string;
  payrollId: string; // e.g. "PAY-2026-10-0001"
  period: string; // e.g. "2026-10"
  employee: IEmployee | string;
  basicSalary: number;
  allowances: number;
  deductions: number;
  bonuses: number;
  grossPayable: number;
  paidAmount: number;
  dueAmount: number;
  status: PayrollObligationStatus;
  paymentHistory: IPayrollPaymentRecord[];
  approvedBy?: {
    email: string;
    name?: string;
    userId?: string;
    date?: Date | string;
  };
  generatedAt: Date | string;
  notes?: string;
  createdAt?: Date | string;
  updatedAt?: Date | string;
}

export type PopulatedPayrollObligation = IPayrollObligation & {
  employee: IEmployee;
};

// ==========================================
// EXPENSE & FINANCIAL LEDGER TYPES
// ==========================================

export type ExpenseCategory =
  | "Salaries & Payroll"
  | "Rent"
  | "Electricity & Utilities"
  | "Internet & Communications"
  | "Marketing & Advertising"
  | "Equipment & Supplies"
  | "Academic & Training Materials"
  | "Software & Subscriptions"
  | "Transport"
  | "Maintenance"
  | "Accessories"
  | "Hospitality"
  | "Other Operating Costs";

export type ExpenseStatus =
  | "Unpaid"
  | "Partial"
  | "Fully Paid"
  | "Overdue"
  | "Cancelled";

export interface IExpensePaymentRecord {
  amount: number;
  paymentDate: Date | string;
  paymentMethod: OctalPaymentMethod;
  transactionRef?: string;
  accountId?: string;
  paidBy: {
    email: string;
    name?: string;
    userId?: string;
  };
  notes?: string;
}

export interface IExpense {
  _id: string;
  expenseNo: string; // e.g. "EXP-000001"
  category: ExpenseCategory;
  title: string;
  description?: string;
  amount: number;
  paidAmount: number;
  dueAmount: number;
  expenseDate: Date | string;
  dueDate?: Date | string;
  recipientName?: string;
  paymentMethod?: OctalPaymentMethod;
  supportingDocUrl?: string;
  isRecurring: boolean;
  recurrenceFrequency?: "monthly" | "quarterly" | "yearly";
  status: ExpenseStatus;
  paymentHistory: IExpensePaymentRecord[];
  createdBy: {
    email: string;
    name?: string;
    userId?: string;
  };
  approvedBy?: {
    email: string;
    name?: string;
    userId?: string;
    date?: Date | string;
  };
  notes?: string;
  createdAt?: Date | string;
  updatedAt?: Date | string;
}

export type AccountType = "Cash" | "Bank" | "MFS";

export interface IAccount {
  _id: string;
  accountName: string;
  accountNumber?: string;
  type: AccountType;
  bankName?: string;
  openingBalance: number;
  currentBalance: number;
  isDefault: boolean;
  isActive: boolean;
  notes?: string;
  createdAt?: Date | string;
  updatedAt?: Date | string;
}

export type LedgerEntryType = "CREDIT" | "DEBIT";

export interface ILedgerEntry {
  _id: string;
  entryNo: string; // e.g. "LED-000001"
  account: IAccount | string;
  type: LedgerEntryType; // CREDIT: cash in, DEBIT: cash out
  amount: number;
  balanceAfter: number;
  sourceModule: "payments" | "commissions" | "payroll" | "expenses" | "adjustment";
  sourceReferenceId?: string;
  description: string;
  transactionDate: Date | string;
  recordedBy: {
    email: string;
    name?: string;
    userId?: string;
  };
  createdAt?: Date | string;
}

// ==========================================
// FINANCIAL DASHBOARD & STATS TYPES
// ==========================================

export interface OctalFinancialDashboardStats {
  openingBalance: number;
  closingCashBalance: number;
  totalStudentCollections: number;
  totalStudentDues: number;
  instructorCommissionsEarned: number;
  instructorCommissionsPaid: number;
  approvedUnpaidCommissions: number;
  totalSalaryObligations: number;
  salariesPaid: number;
  outstandingSalaryBalances: number;
  totalOtherExpenses: number;
  unpaidExpenseObligations: number;
  actualPayouts: number;
  // Indicative Reserve = Cash - (Unpaid Commissions + Outstanding Salaries + Unpaid Expenses)
  totalOutstandingLiabilities: number;
  estimatedReserveAfterCommitments: number;
  activeStudentsCount: number;
  activeBatchesCount: number;
  totalEmployeesCount: number;
}

export interface InstructorDashboardStats {
  instructorName: string;
  assignedBatchesCount: number;
  assignedStudentsCount: number;
  monthlySalary: number;
  totalCommissionEarned: number;
  totalCommissionPaid: number;
  pendingSettlementAmount: number;
  recentCommissions: ICommissionEntry[];
  assignedBatches: IBatch[];
}

// ==========================================
// ACTIVITY LOG & NOTIFICATION (SHARED)
// ==========================================

export interface IActivityLog {
  _id: string;
  actorEmail: string;
  actorRole: AdminRole;
  action: string;
  module: AppModule | "system";
  resourceId?: string;
  resourceName?: string;
  details: string;
  metadata?: Record<string, unknown>;
  ipAddress?: string;
  createdAt: Date | string;
}

export interface INotification {
  _id: string;
  actorEmail: string;
  actorName?: string;
  actorRole: AdminRole;
  action: string;
  module: AppModule | "system";
  title: string;
  message: string;
  link?: string;
  recipientEmails?: string[];
  readBy: string[];
  createdAt: Date | string;
}

export interface GetActivityLogsParams {
  module?: string;
  action?: string;
  actorEmail?: string;
  search?: string;
  startDate?: string;
  endDate?: string;
  page?: number;
  limit?: number;
}

export type PaymentMethod = OctalPaymentMethod;
