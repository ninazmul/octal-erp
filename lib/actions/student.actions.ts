"use server";

import { connectToDatabase } from "@/lib/database";
import Student from "@/lib/database/models/student.model";
import Enrollment from "@/lib/database/models/enrollment.model";
import Payment from "@/lib/database/models/payment.model";
import Account from "@/lib/database/models/account.model";
import Ledger from "@/lib/database/models/ledger.model";
import Course from "@/lib/database/models/course.model";
import Batch from "@/lib/database/models/batch.model";
import FreeBatchAdmission from "@/lib/database/models/freeBatchAdmission.model";
import CommissionEntry from "@/lib/database/models/commissionEntry.model";
import Counter from "@/lib/database/models/counter.model";
import Admin from "@/lib/database/models/admin.model";
import Notification from "@/lib/database/models/notification.model";
import AdmissionDiscountRequest from "@/lib/database/models/admissionDiscountRequest.model";
import IdCardTemplate from "@/lib/database/models/idCardTemplate.model";
import type { IAdmissionDiscountRequestDocument } from "@/lib/database/models/admissionDiscountRequest.model";
import { escapeRegex, formatSL, normalizePagination } from "@/lib/utils";
import {
  getCurrentAdminProfile,
  requirePermission,
  logActivityAndNotify,
} from "@/lib/auth-guard";
import mongoose from "mongoose";
import { revalidatePath } from "next/cache";

// Sequential ID generators
async function getNextStudentId(courseCode: string, admissionDate = new Date()): Promise<string> {
  const normalizedCourseCode = courseCode.trim().toUpperCase();
  if (!normalizedCourseCode) throw new Error("A valid course code is required to generate the student ID.");
  const year = String(admissionDate.getFullYear()).slice(-2);
  const counterId = "octal_student_id_global";
  const existingCounter = await Counter.findById(counterId).select("_id").lean();
  let initialSequence = 0;

  if (!existingCounter) {
    const existingStudents = await Student.find({ studentId: /-\d{2}\d{4,}$/ })
      .select("studentId")
      .lean();
    initialSequence = existingStudents.reduce((maximum, student) => {
      const match = student.studentId.match(/-\d{2}(\d{4,})$/);
      return match ? Math.max(maximum, Number(match[1])) : maximum;
    }, 0);
  }

  const incrementSequence = [{
    $set: { seq: { $add: [{ $ifNull: ["$seq", initialSequence] }, 1] } },
  }];
  let counter;
  try {
    counter = await Counter.findOneAndUpdate(
      { _id: counterId },
      incrementSequence,
      { new: true, upsert: !existingCounter }
    );
  } catch (error) {
    // If two first admissions race to initialize the shared counter, retry against the winner.
    if (existingCounter || (error as { code?: number }).code !== 11000) throw error;
    counter = await Counter.findOneAndUpdate(
      { _id: counterId },
      incrementSequence,
      { new: true }
    );
  }
  if (!counter) throw new Error("Unable to allocate the next student ID. Please try again.");
  return `${normalizedCourseCode}-${year}${formatSL(counter.seq, 4)}`;
}

async function getNextEnrollmentId(): Promise<string> {
  const counter = await Counter.findByIdAndUpdate(
    "octal_enrollment_id",
    { $inc: { seq: 1 } },
    { new: true, upsert: true }
  );
  return `OCT-ENR-${formatSL(counter.seq, 4)}`;
}

async function createInstructorAdmissionEarning(enrollment: { _id: mongoose.Types.ObjectId; batch: mongoose.Types.ObjectId; finalPayableAmount: number }, batch: { instructors?: mongoose.Types.ObjectId[]; instructorPayoutType?: "none" | "percentage" | "fixed"; instructorPayoutValue?: number }) {
  const instructorId = batch.instructors?.[0];
  const type = batch.instructorPayoutType || "none";
  const value = Math.max(0, Number(batch.instructorPayoutValue || 0));
  if (!instructorId || type === "none" || value <= 0) return 0;
  try {
    await CommissionEntry.createCollection();
  } catch (error) {
    if ((error as { code?: number }).code !== 48) throw error;
  }
  if (type === "fixed" && await CommissionEntry.exists({ batchPayoutKey: enrollment.batch })) return 0;

  // Migrate the former non-sparse payment index so multiple admission earnings may omit payment.
  const indexes = await CommissionEntry.collection.indexes();
  const paymentIndex = indexes.find((index) => index.key?.payment === 1);
  if (paymentIndex && (!paymentIndex.unique || !paymentIndex.sparse)) {
    await CommissionEntry.collection.dropIndex(paymentIndex.name!);
  }
  if (!paymentIndex || !paymentIndex.sparse || !paymentIndex.unique) {
    await CommissionEntry.collection.createIndex({ payment: 1 }, { unique: true, sparse: true });
  }
  const admissionIndex = indexes.find((index) => index.key?.admissionKey === 1);
  if (!admissionIndex) {
    await CommissionEntry.collection.createIndex({ admissionKey: 1 }, { unique: true, sparse: true });
  }
  const batchPayoutIndex = indexes.find((index) => index.key?.batchPayoutKey === 1);
  if (!batchPayoutIndex) {
    await CommissionEntry.collection.createIndex({ batchPayoutKey: 1 }, { unique: true, sparse: true });
  }

  let amount = value;
  if (type === "percentage") {
    const [feeTotals, existingEntries] = await Promise.all([
      Enrollment.aggregate([
        { $match: { batch: enrollment.batch, status: { $ne: "Dropped" } } },
        { $group: { _id: null, totalPayable: { $sum: "$finalPayableAmount" } } },
      ]),
      CommissionEntry.find({ batch: enrollment.batch, payoutType: "percentage" })
        .select("commissionEarned")
        .lean(),
    ]);
    const targetTotal = Math.round(((feeTotals[0]?.totalPayable || 0) * value / 100) * 100) / 100;
    const earnedSoFar = existingEntries.reduce((sum, entry) => sum + (entry.commissionEarned || 0), 0);
    amount = Math.round((targetTotal - earnedSoFar) * 100) / 100;
    if (amount === 0) return 0;

    const pendingEntry = await CommissionEntry.findOne({
      batch: enrollment.batch,
      payoutType: "percentage",
      settlementId: null,
      paidAmount: 0,
      status: "earned",
    });
    if (pendingEntry) {
      pendingEntry.commissionEarned = Math.max(0, pendingEntry.commissionEarned + amount);
      pendingEntry.remainingCommission = Math.max(0, pendingEntry.commissionEarned - pendingEntry.paidAmount);
      pendingEntry.commissionRate = value;
      pendingEntry.payoutValue = value;
      await pendingEntry.save();
      return Math.max(0, amount);
    }
    if (amount < 0) return 0;
  }

  await CommissionEntry.create({
    ...(type === "fixed" ? { batchPayoutKey: enrollment.batch } : { admissionKey: enrollment._id }),
    enrollment: enrollment._id,
    batch: enrollment.batch,
    referrer: instructorId,
    collectedAmount: 0,
    commissionRate: type === "percentage" ? value : 0,
    payoutType: type,
    payoutValue: value,
    commissionEarned: amount,
    status: "earned",
    paidAmount: 0,
    remainingCommission: amount,
  });
  return amount;
}

// ==========================================
// GET STUDENTS
// ==========================================

export async function getStudents(params?: {
  search?: string;
  status?: string;
  batchId?: string;
  courseId?: string;
  page?: number;
  limit?: number;
}) {
  const profile = await requirePermission("students", "read");
  await connectToDatabase();

  const query: Record<string, unknown> = {};

  if (params?.status && params.status !== "all") {
    query.status = params.status;
  }

  const searchTerm = params?.search?.trim();
  if (searchTerm) {
    const search = new RegExp(escapeRegex(searchTerm), "i");
    query.$or = [
      { fullName: search },
      { studentId: search },
      { phone: search },
      { email: search },
    ];
  }

  // Instructor scoping: only see students enrolled in assigned courses/batches
  if (profile.role === "instructor") {
    if (!profile.employeeId) {
      query._id = { $in: [] };
    } else {
      const instructorBatches = await Batch.find({ instructors: profile.employeeId })
        .select("_id")
        .lean();
      const batchIds = instructorBatches.map((batch) => batch._id);
      const studentIds = await Enrollment.distinct("student", { batch: { $in: batchIds } });
      query._id = { $in: studentIds };
    }
  }

  const { page, limit } = normalizePagination(params?.page, params?.limit);
  const skip = (page - 1) * limit;

  const total = await Student.countDocuments(query);
  const students = await Student.find(query)
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(limit)
    .lean();

  // Aggregate enrollment summaries per student
  const enrollmentSummaries = students.length
    ? await Enrollment.aggregate([
        { $match: { student: { $in: students.map((student) => student._id) } } },
        {
          $group: {
            _id: "$student",
            totalEnrollmentsCount: { $sum: 1 },
            totalPayableSum: { $sum: { $ifNull: ["$finalPayableAmount", 0] } },
            totalPaidSum: { $sum: { $ifNull: ["$totalCollectedAmount", 0] } },
            totalDueSum: { $sum: { $ifNull: ["$remainingDue", 0] } },
          },
        },
      ])
    : [];
  const summaryByStudent = new Map(
    enrollmentSummaries.map((summary) => [String(summary._id), summary])
  );

  interface PopulatedDiscountRequestItem {
    _id: string | mongoose.Types.ObjectId;
    studentName: string;
    studentPhone: string;
    studentEmail?: string;
    course?: { _id: string; title?: string; code?: string; defaultFee?: number } | null;
    batch?: { _id: string; batchName?: string; batchCode?: string } | null;
    requestedAmount: number;
    approvedAmount?: number;
    reason: string;
    adminNotes?: string;
    status: string;
    requestedBy: { email: string; name?: string; role: string };
    student?: string | mongoose.Types.ObjectId;
    createdAt: Date;
  }

  // Fetch active admission discount requests to enrich students or unlinked discount requests
  const activeDiscountRequests = (await AdmissionDiscountRequest.find({
    status: { $in: ["Pending", "Approved"] },
  })
    .populate("course", "title code defaultFee")
    .populate("batch", "batchName batchCode")
    .lean()) as unknown as PopulatedDiscountRequestItem[];

  const discountRequestByStudentId = new Map<string, PopulatedDiscountRequestItem>();
  const discountRequestByPhone = new Map<string, PopulatedDiscountRequestItem>();
  for (const req of activeDiscountRequests) {
    if (req.student) {
      discountRequestByStudentId.set(String(req.student), req);
    }
    if (req.studentPhone) {
      discountRequestByPhone.set(req.studentPhone.trim(), req);
    }
  }

  const studentListWithStats: Record<string, unknown>[] = students.map((student) => {
    const attachedReq =
      discountRequestByStudentId.get(String(student._id)) ||
      discountRequestByPhone.get(student.phone);
    const courseFee = Number(attachedReq?.course?.defaultFee || 0);
    const reqDiscount = Number(attachedReq?.approvedAmount || attachedReq?.requestedAmount || 0);

    return {
      ...student,
      totalEnrollmentsCount:
        summaryByStudent.get(String(student._id))?.totalEnrollmentsCount ||
        (attachedReq ? 1 : 0),
      totalPayableSum:
        summaryByStudent.get(String(student._id))?.totalPayableSum ||
        (attachedReq ? Math.max(0, courseFee - reqDiscount) : 0),
      totalPaidSum:
        summaryByStudent.get(String(student._id))?.totalPaidSum || 0,
      totalDueSum:
        summaryByStudent.get(String(student._id))?.totalDueSum ||
        (attachedReq ? Math.max(0, courseFee - reqDiscount) : 0),
      discountRequestId: attachedReq ? String(attachedReq._id) : undefined,
      requestedDiscount: attachedReq?.requestedAmount,
      approvedDiscount: attachedReq?.approvedAmount,
      discountReason: attachedReq?.reason,
      requestedCourse: attachedReq?.course,
      requestedBatch: attachedReq?.batch,
      requestedBy: attachedReq?.requestedBy,
    };
  });

  // If there are unlinked discount requests without student documents in DB, merge them
  const studentPhones = new Set(students.map((s) => s.phone));
  const studentDocIds = new Set(students.map((s) => String(s._id)));
  const unlinkedRequests = activeDiscountRequests.filter((req) => {
    const hasPhone = studentPhones.has(req.studentPhone);
    const hasId = req.student ? studentDocIds.has(String(req.student)) : false;
    return !hasPhone && !hasId;
  });

  for (const req of unlinkedRequests) {
    if (params?.status && params.status !== "all" && params.status !== "Discount Requested") {
      continue;
    }
    if (searchTerm) {
      const search = new RegExp(escapeRegex(searchTerm), "i");
      if (
        !search.test(req.studentName) &&
        !search.test(req.studentPhone) &&
        !search.test(req.studentEmail || "")
      ) {
        continue;
      }
    }
    const courseFee = Number(req.course?.defaultFee || 0);
    const reqDiscount = Number(req.approvedAmount || req.requestedAmount || 0);
    studentListWithStats.push({
      _id: String(req._id),
      studentId: "REQ-DISC",
      fullName: req.studentName,
      phone: req.studentPhone,
      email: req.studentEmail || "",
      status: "Discount Requested" as const,
      admissionDate: req.createdAt,
      createdAt: req.createdAt,
      totalEnrollmentsCount: 1,
      totalPayableSum: Math.max(0, courseFee - reqDiscount),
      totalPaidSum: 0,
      totalDueSum: Math.max(0, courseFee - reqDiscount),
      discountRequestId: String(req._id),
      requestedDiscount: req.requestedAmount,
      approvedDiscount: req.approvedAmount,
      discountReason: req.reason,
      requestedCourse: req.course,
      requestedBatch: req.batch,
      requestedBy: req.requestedBy,
    });
  }

  const pendingDiscountCount = await AdmissionDiscountRequest.countDocuments({ status: "Pending" });

  return JSON.parse(
    JSON.stringify({
      students: studentListWithStats,
      total: total + unlinkedRequests.length,
      page,
      totalPages: Math.ceil((total + unlinkedRequests.length) / limit),
      pendingDiscountCount,
    })
  );
}

// ==========================================
// GET STUDENT BY ID
// ==========================================

export async function getStudentById(id: string) {
  const profile = await requirePermission("students", "read");
  await connectToDatabase();

  const student = await Student.findById(id).lean();
  if (!student) throw new Error("Student not found");

  if (profile.role === "instructor") {
    if (!profile.employeeId) {
      throw new Error("Forbidden: Instructor profile is not linked to an employee.");
    }
    const batches = await Batch.find({ instructors: profile.employeeId })
      .select("_id")
      .lean();
    const hasAssignedEnrollment = await Enrollment.exists({
      student: student._id,
      batch: { $in: batches.map((batch) => batch._id) },
    });
    if (!hasAssignedEnrollment) throw new Error("Forbidden: You are not assigned to this student.");
  }

  const enrollments = await Enrollment.find({ student: id })
    .populate("course", "title code durationMonths defaultFee")
    .populate("batch", "batchCode batchName startDate endDate status scheduleDescription")
    .sort({ createdAt: -1 })
    .lean();

  const payments = await Payment.find({ student: id })
    .populate("batch", "batchCode batchName")
    .sort({ paymentDate: -1 })
    .lean();

  const totalPayableSum = enrollments.reduce(
    (sum, e) => sum + (e.finalPayableAmount || 0),
    0
  );
  const totalPaidSum = enrollments.reduce(
    (sum, e) => sum + (e.totalCollectedAmount || 0),
    0
  );
  const totalDueSum = enrollments.reduce(
    (sum, e) => sum + (e.remainingDue || 0),
    0
  );

  return JSON.parse(
    JSON.stringify({
      ...student,
      enrollments,
      payments,
      totalPayableSum,
      totalPaidSum,
      totalDueSum,
    })
  );
}

// ==========================================
// ADMIT STUDENT (NEW OR RETURNING)
// ==========================================

export async function admitStudent(data: {
  // Student Profile
  studentId?: string; // If existing student
  fullName: string;
  phone: string;
  email?: string;
  profileImageUrl?: string;
  guardianName?: string;
  guardianPhone?: string;
  address?: string;
  notes?: string;

  // Enrollment Info
  courseId: string;
  batchId: string;

  discountRequestId?: string;
  initialPaymentAmount?: number;
  initialPaymentMethod?: "Cash" | "Bank Transfer" | "bKash" | "Nagad" | "Rocket" | "Card" | "Other";
  initialPaymentRef?: string;
}) {
  const currentProfile = await getCurrentAdminProfile();
  if (!currentProfile) throw new Error("Unauthorized: Access is restricted to authorized administrators.");
  const actor = currentProfile.role === "instructor"
    ? await requirePermission("students", "read")
    : await requirePermission("students", "write");
  await connectToDatabase();

  const course = await Course.findById(data.courseId);
  if (!course) throw new Error("Course not found");

  const batch = await Batch.findById(data.batchId);
  if (!batch) throw new Error("Batch not found");
  if (String(batch.course) !== String(course._id)) throw new Error("Selected course does not match this batch.");
  const isFreeBatch = batch.feeType === "Free";
  if (isFreeBatch && (data.discountRequestId || Number(data.initialPaymentAmount || 0) > 0)) {
    throw new Error("Free batch admissions do not use discounts or payments.");
  }
  const admissionPaymentAccount = actor.role === "pro" && Number(data.initialPaymentAmount || 0) > 0
    ? await Account.findOne({ isDefault: true, isActive: true })
    : null;
  if (actor.role === "pro" && Number(data.initialPaymentAmount || 0) > 0 && !admissionPaymentAccount) {
    throw new Error("No active system default deposit account is configured for this admission payment.");
  }

  const isInstructorAdmission = actor.role === "instructor";
  if (isInstructorAdmission) {
    if (!actor.employeeId) throw new Error("Your instructor account is not linked to an employee record.");
    const isAssignedToBatch = batch.instructors.some((instructorId) => String(instructorId) === actor.employeeId);
    const isAssignedToCourse = course.instructors.some((instructorId) => String(instructorId) === actor.employeeId);
    if (!isAssignedToBatch || !isAssignedToCourse || String(batch.course) !== String(course._id)) {
      throw new Error("You can only admit students into your assigned courses and batches.");
    }
  }

  // Check seat capacity
  const currentBatchEnrollments = isFreeBatch
    ? await FreeBatchAdmission.countDocuments({ batch: data.batchId })
    : await Enrollment.countDocuments({ batch: data.batchId, status: { $ne: "Dropped" } });
  if (currentBatchEnrollments >= batch.maxCapacity) {
    throw new Error(
      `Batch ${batch.batchName} has reached maximum seat capacity (${batch.maxCapacity}).`
    );
  }

  // 1. Resolve or Create Student
  let studentDoc;
  if (data.studentId) {
    studentDoc = await Student.findOne({ studentId: data.studentId });
  }

  if (!studentDoc) {
    // Check by phone number to prevent duplicates
    const existingByPhone = await Student.findOne({ phone: data.phone.trim() });
    if (existingByPhone) {
      studentDoc = existingByPhone;
      // Update contact details if provided
      if (data.fullName) studentDoc.fullName = data.fullName.trim();
      if (data.email) studentDoc.email = data.email.trim().toLowerCase();
      if (data.guardianName) studentDoc.guardianName = data.guardianName.trim();
      if (data.guardianPhone) studentDoc.guardianPhone = data.guardianPhone.trim();
      if (data.address) studentDoc.address = data.address.trim();
      await studentDoc.save();
    } else {
      const generatedStudentId = await getNextStudentId(course.code);
      studentDoc = await Student.create({
        studentId: generatedStudentId,
        fullName: data.fullName.trim(),
        phone: data.phone.trim(),
        email: data.email?.trim().toLowerCase() || "",
        profileImageUrl: data.profileImageUrl?.trim() || "",
        guardianName: data.guardianName?.trim() || "",
        guardianPhone: data.guardianPhone?.trim() || "",
        address: data.address?.trim() || "",
        notes: data.notes?.trim() || "",
        status: "Active",
        admissionDate: new Date(),
      });
    }
  }

  if (data.profileImageUrl !== undefined) {
    studentDoc.profileImageUrl = data.profileImageUrl.trim();
    await studentDoc.save();
  }

  if (isFreeBatch) {
    const existingFreeAdmission = await FreeBatchAdmission.findOne({ student: studentDoc._id, batch: batch._id });
    if (existingFreeAdmission) {
      throw new Error(`Student ${studentDoc.fullName} already has a free admission record for batch ${batch.batchName}.`);
    }
    const existingEnrollment = await Enrollment.findOne({ student: studentDoc._id, batch: batch._id });
    if (existingEnrollment) throw new Error(`Student ${studentDoc.fullName} is already enrolled in batch ${batch.batchName}.`);

    const freeAdmission = await FreeBatchAdmission.create({
      student: studentDoc._id,
      course: course._id,
      batch: batch._id,
      status: "Pending",
      admittedBy: { email: actor.email, name: actor.name || "", userId: String(actor._id) },
      notes: data.notes?.trim() || "",
    });
    await logActivityAndNotify({
      actor,
      action: "ADMIT_STUDENT_TO_FREE_BATCH",
      module: "students",
      resourceId: String(studentDoc._id),
      resourceName: studentDoc.fullName,
      details: `Submitted free batch admission for ${studentDoc.fullName} (${studentDoc.studentId}) to ${batch.batchName}. Approval is pending.`,
    });
    revalidatePath("/students");
    revalidatePath("/academic/batches");
    revalidatePath(`/academic/batches/${batch._id}`);
    return JSON.parse(JSON.stringify({ student: studentDoc, freeAdmission, isFreeBatch: true }));
  }

  // 2. Prevent duplicate enrollment in the same batch
  const existingEnrollment = await Enrollment.findOne({
    student: studentDoc._id,
    batch: batch._id,
  });
  if (existingEnrollment) {
    throw new Error(
      `Student ${studentDoc.fullName} is already enrolled in batch ${batch.batchName} (${existingEnrollment.enrollmentId}).`
    );
  }

  // 3. Compute Financial Invariants
  // Admission fees and commissions are sourced from course/rule settings.
  const agreedFee = Math.max(0, Number(course.defaultFee || 0));
  let discount = 0;
  let approvedDiscountRequest: IAdmissionDiscountRequestDocument | null = null;
  if (data.discountRequestId) {
    approvedDiscountRequest = await AdmissionDiscountRequest.findById(data.discountRequestId);
    if (!approvedDiscountRequest || approvedDiscountRequest.status !== "Approved") throw new Error("Approved discount request not found.");
    const isRequester = approvedDiscountRequest.requestedBy.email === actor.email.toLowerCase();
    const isAdmin = ["admin", "super_admin"].includes(actor.role);
    if (!isRequester && !isAdmin) throw new Error("You cannot use this discount request.");
    if (String(approvedDiscountRequest.course) !== String(course._id) || String(approvedDiscountRequest.batch) !== String(batch._id)) throw new Error("Discount request does not match this course and batch.");
    if (approvedDiscountRequest.studentPhone !== data.phone.trim()) throw new Error("Discount request does not match this student.");
    discount = Math.min(Math.max(0, approvedDiscountRequest.approvedAmount), agreedFee);
  }
  const registrationFee = Math.max(0, Number(batch.registrationAmount || 0));
  const idCardTemplate = await IdCardTemplate.findOne({ role: "student" }).select("idCardFee").lean();
  const idCardFee = Math.max(0, Number(idCardTemplate?.idCardFee || 0));
  const finalPayableAmount = Math.max(0, agreedFee - discount) + registrationFee + idCardFee;
  const initialPaymentAmount = Number(data.initialPaymentAmount || 0);
  if (!Number.isFinite(initialPaymentAmount) || initialPaymentAmount < 0 || initialPaymentAmount > finalPayableAmount) {
    throw new Error("Admission payment must be between ৳0 and the final payable amount.");
  }
  const validPaymentMethods = ["Cash", "Bank Transfer", "bKash", "Nagad", "Rocket", "Card", "Other"];
  if (initialPaymentAmount > 0 && !validPaymentMethods.includes(data.initialPaymentMethod || "")) {
    throw new Error("Select a valid payment method for the admission payment.");
  }
  if (initialPaymentAmount > 0 && !data.initialPaymentMethod) throw new Error("Select a payment method for the admission payment.");
  const paymentAccount = initialPaymentAmount > 0
    ? actor.role === "pro"
      ? admissionPaymentAccount
      : await Account.findOne({ isDefault: true, isActive: true }) || await Account.findOne({ isActive: true })
    : null;
  if (initialPaymentAmount > 0 && actor.role === "pro" && !paymentAccount) throw new Error("No active system default deposit account is configured for this admission payment.");
  const totalCollectedAmount = initialPaymentAmount;
  const remainingDue = Math.max(0, finalPayableAmount - initialPaymentAmount);

  // 4. Create Enrollment. Instructor earnings are attached to the batch, never an admission referrer.
  const generatedEnrollmentId = await getNextEnrollmentId();
  const enrollment = await Enrollment.create({
    enrollmentId: generatedEnrollmentId,
    student: studentDoc._id,
    course: course._id,
    batch: batch._id,
    agreedFee,
    discount,
    registrationFee,
    idCardFee,
    finalPayableAmount,
    totalCollectedAmount,
    remainingDue,
    status: "Active",
    admittedBy: {
      email: actor.email,
      name: actor.name || "",
      userId: actor._id,
    },
    notes: data.notes?.trim() || "",
  });

  if (initialPaymentAmount > 0) {
    const receiptCounter = await Counter.findByIdAndUpdate("octal_receipt_no", { $inc: { seq: 1 } }, { new: true, upsert: true });
    const receiptNo = `REC-${formatSL(receiptCounter.seq, 6)}`;
    const paymentDate = new Date();
    await Payment.create({
      receiptNo,
      enrollment: enrollment._id,
      student: studentDoc._id,
      batch: batch._id,
      amount: initialPaymentAmount,
      paymentMethod: data.initialPaymentMethod,
      transactionRef: data.initialPaymentRef?.trim() || "",
      status: "confirmed",
      paymentDate,
      collectedBy: { email: actor.email, name: actor.name || "", userId: actor._id },
      notes: "Admission-time payment",
    });
    if (paymentAccount) {
      paymentAccount.currentBalance += initialPaymentAmount;
      await paymentAccount.save();
      const ledgerCounter = await Counter.findByIdAndUpdate("octal_ledger_no", { $inc: { seq: 1 } }, { new: true, upsert: true });
      await Ledger.create({
        entryNo: `LED-${formatSL(ledgerCounter.seq, 6)}`,
        account: paymentAccount._id,
        type: "CREDIT",
        amount: initialPaymentAmount,
        balanceAfter: paymentAccount.currentBalance,
        sourceModule: "payments",
        sourceReferenceId: receiptNo,
        description: `Student payment ${receiptNo} from ${studentDoc.fullName} for ${batch.batchName} (${data.initialPaymentMethod})`,
        transactionDate: paymentDate,
        recordedBy: { email: actor.email, name: actor.name || "", userId: actor._id },
      });
    }
  }

  const commissionEarned = await createInstructorAdmissionEarning(enrollment, batch);

  if (approvedDiscountRequest) {
    approvedDiscountRequest.status = "Used";
    approvedDiscountRequest.student = studentDoc._id;
    approvedDiscountRequest.enrollment = enrollment._id;
    await approvedDiscountRequest.save();
  }

  await logActivityAndNotify({
    actor,
    action: "ADMIT_STUDENT",
    module: "students",
    resourceId: String(studentDoc._id),
    resourceName: studentDoc.fullName,
    details: `Admitted student ${studentDoc.fullName} (${studentDoc.studentId}) to batch ${batch.batchName}. Course fee: ৳${agreedFee}, discount: ৳${discount}, registration: ৳${registrationFee}, ID card: ৳${idCardFee}, total payable: ৳${finalPayableAmount}. Instructor batch earning: ৳${commissionEarned}.`,
  });

  revalidatePath("/students");
  revalidatePath("/payments");
  revalidatePath("/finance");
  revalidatePath("/academic/batches");
  return JSON.parse(
    JSON.stringify({
      student: studentDoc,
      enrollment,
    })
  );
}

export async function requestAdmissionDiscount(data: {
  studentName: string;
  studentPhone: string;
  studentEmail?: string;
  courseId: string;
  batchId: string;
  requestedAmount: number;
  reason: string;
}) {
  const actor = await requirePermission("students", "read");
  await connectToDatabase();

  const studentName = data.studentName.trim();
  const studentPhone = data.studentPhone.trim();
  const reason = data.reason.trim();
  const requestedAmount = Number(data.requestedAmount);
  if (!studentName || !studentPhone || !reason) {
    throw new Error("Student name, phone, and a discount request reason are required.");
  }
  if (!Number.isFinite(requestedAmount) || requestedAmount <= 0) {
    throw new Error("Enter a requested discount amount greater than zero.");
  }

  const [course, batch] = await Promise.all([
    Course.findById(data.courseId).select("title code defaultFee instructors"),
    Batch.findById(data.batchId).select("batchName batchCode course instructors feeType"),
  ]);
  if (!course || !batch || String(batch.course) !== String(course._id)) {
    throw new Error("Select a valid course and batch.");
  }
  if (batch.feeType === "Free") throw new Error("Discount requests are not available for free batches.");
  if (requestedAmount > Number(course.defaultFee || 0)) {
    throw new Error("Requested discount cannot exceed the course fee.");
  }

  if (["instructor", "staff"].includes(actor.role)) {
    if (!actor.employeeId) throw new Error("Your account is not linked to an employee record.");
    const assignedToCourse = course.instructors.some((id) => String(id) === actor.employeeId);
    const assignedToBatch = batch.instructors.some((id) => String(id) === actor.employeeId);
    if (!assignedToCourse || !assignedToBatch) {
      throw new Error("You can only request discounts for your assigned course and batch.");
    }
  }

  const recipients = await Admin.find({
    role: { $in: ["admin", "super_admin"] },
    isActive: true,
  }).select("email").lean();
  const recipientEmails = [...new Set(recipients.map((recipient) => recipient.email.toLowerCase()))];
  if (recipientEmails.length === 0) throw new Error("No active administrators are available to receive discount requests.");

  let studentDoc = await Student.findOne({ phone: studentPhone });
  if (!studentDoc) {
    const newStudentId = await getNextStudentId(course.code);
    studentDoc = await Student.create({
      studentId: newStudentId,
      fullName: studentName,
      phone: studentPhone,
      email: data.studentEmail?.trim().toLowerCase() || "",
      status: "Discount Requested",
      admissionDate: new Date(),
    });
  } else if (studentDoc.status !== "Active") {
    studentDoc.status = "Discount Requested";
    await studentDoc.save();
  }

  await AdmissionDiscountRequest.create({
    studentName,
    studentPhone,
    studentEmail: data.studentEmail?.trim().toLowerCase() || "",
    course: course._id,
    batch: batch._id,
    requestedAmount,
    reason,
    requestedBy: { email: actor.email.toLowerCase(), name: actor.name || "", role: actor.role },
    student: studentDoc._id,
    status: "Pending",
  });
  await Notification.create({
    actorEmail: actor.email,
    actorName: actor.name?.trim() || actor.email.split("@")[0],
    actorRole: actor.role,
    action: "DISCOUNT_REQUEST",
    module: "students",
    title: "Student discount approval requested",
    message: `${studentName} (${studentPhone}${data.studentEmail?.trim() ? `, ${data.studentEmail.trim()}` : ""}) requests ৳${requestedAmount.toLocaleString()} discount for ${course.title} (${course.code}), batch ${batch.batchName} (${batch.batchCode}). Reason: ${reason}`,
    link: `/students?status=Discount+Requested`,
    recipientEmails,
  });

  await logActivityAndNotify({
    actor,
    action: "REQUEST_ADMISSION_DISCOUNT",
    module: "students",
    resourceId: String(batch._id),
    resourceName: studentName,
    details: `Requested ৳${requestedAmount.toLocaleString()} admission discount for ${studentName} in ${course.title}, batch ${batch.batchName}. Reason: ${reason}`,
  });

  revalidatePath("/students");
  return { success: true };
}

export async function allowDiscountAndActivateStudent(data: {
  discountRequestId?: string;
  studentId?: string;
  fullName?: string;
  phone?: string;
  email?: string;
  courseId: string;
  batchId: string;
  allowedDiscount: number;
  adminNotes?: string;
}) {
  const actor = await requirePermission("students", "write");
  if (!["admin", "super_admin"].includes(actor.role)) {
    throw new Error("Forbidden: Only Admins or Super Admins can allow discounts and activate students.");
  }
  await connectToDatabase();

  let requestDoc = null;
  if (data.discountRequestId && mongoose.Types.ObjectId.isValid(data.discountRequestId)) {
    requestDoc = await AdmissionDiscountRequest.findById(data.discountRequestId);
  }

  const [course, batch] = await Promise.all([
    Course.findById(data.courseId),
    Batch.findById(data.batchId),
  ]);
  if (!course || !batch) throw new Error("Course or batch not found.");
  if (batch.feeType === "Free") throw new Error("Manual discount activation is not available for free batches.");

  const courseFee = Number(course.defaultFee || 0);
  const discount = Math.min(Math.max(0, Number(data.allowedDiscount)), courseFee);
  const registrationFee = Math.max(0, Number(batch.registrationAmount || 0));
  const idCardTemplate = await IdCardTemplate.findOne({ role: "student" }).select("idCardFee").lean();
  const idCardFee = Math.max(0, Number(idCardTemplate?.idCardFee || 0));
  const finalPayable = Math.max(0, courseFee - discount) + registrationFee + idCardFee;

  const phone = (data.phone || requestDoc?.studentPhone || "").trim();
  const fullName = (data.fullName || requestDoc?.studentName || "Student").trim();
  const email = (data.email || requestDoc?.studentEmail || "").trim().toLowerCase();

  let studentDoc = null;
  if (data.studentId && mongoose.Types.ObjectId.isValid(data.studentId)) {
    studentDoc = await Student.findById(data.studentId);
  }
  if (!studentDoc && requestDoc?.student && mongoose.Types.ObjectId.isValid(String(requestDoc.student))) {
    studentDoc = await Student.findById(requestDoc.student);
  }
  if (!studentDoc && phone) {
    studentDoc = await Student.findOne({ phone });
  }

  if (!studentDoc) {
    const newStudentId = await getNextStudentId(course.code);
    studentDoc = await Student.create({
      studentId: newStudentId,
      fullName: fullName || "Student",
      phone: phone || "01700000000",
      email,
      status: "Active",
      admissionDate: new Date(),
    });
  } else {
    studentDoc.status = "Active";
    if (fullName) studentDoc.fullName = fullName;
    if (email) studentDoc.email = email;
    await studentDoc.save();
  }

  // Check if enrollment already exists in batch
  let enrollment = await Enrollment.findOne({ student: studentDoc._id, batch: batch._id });
  if (!enrollment) {
    const enrollmentId = await getNextEnrollmentId();
    enrollment = await Enrollment.create({
      enrollmentId,
      student: studentDoc._id,
      course: course._id,
      batch: batch._id,
      agreedFee: courseFee,
      discount,
      registrationFee,
      idCardFee,
      finalPayableAmount: finalPayable,
      totalCollectedAmount: 0,
      remainingDue: finalPayable,
      status: "Active",
      admittedBy: {
        email: actor.email,
        name: actor.name || "",
        userId: actor._id ? String(actor._id) : "",
      },
      notes: data.adminNotes?.trim() || `Discount ৳${discount.toLocaleString()} manually allowed by ${actor.name || actor.email}.`,
    });
  } else {
    enrollment.agreedFee = courseFee;
    enrollment.discount = discount;
    enrollment.registrationFee = registrationFee;
    enrollment.idCardFee = idCardFee;
    enrollment.finalPayableAmount = finalPayable;
    enrollment.remainingDue = Math.max(0, finalPayable - (enrollment.totalCollectedAmount || 0));
    if (data.adminNotes?.trim()) {
      enrollment.notes = `${enrollment.notes ? enrollment.notes + " | " : ""}${data.adminNotes.trim()}`;
    }
    await enrollment.save();
  }
  await createInstructorAdmissionEarning(enrollment, batch);

  if (!requestDoc) {
    requestDoc = await AdmissionDiscountRequest.findOne({
      $or: [
        { student: studentDoc._id, batch: batch._id },
        { studentPhone: studentDoc.phone, batch: batch._id },
      ],
      status: { $in: ["Pending", "Approved"] },
    });
  }

  if (requestDoc) {
    requestDoc.status = "Used";
    requestDoc.approvedAmount = discount;
    requestDoc.adminNotes = data.adminNotes?.trim() || `Manually allowed ৳${discount.toLocaleString()} and activated.`;
    requestDoc.student = studentDoc._id;
    requestDoc.enrollment = enrollment._id;
    requestDoc.reviewedBy = {
      email: actor.email.toLowerCase(),
      name: actor.name || "",
      date: new Date(),
    };
    await requestDoc.save();
  }

  await logActivityAndNotify({
    actor,
    action: "ALLOW_DISCOUNT_ACTIVATE",
    module: "students",
    resourceId: String(studentDoc._id),
    resourceName: studentDoc.fullName,
    details: `Allowed ৳${discount.toLocaleString()} manual discount for ${studentDoc.fullName} (${studentDoc.studentId}) in ${course.title} and set status to Active.`,
  });

  try {
    revalidatePath("/students");
    revalidatePath(`/students/${String(studentDoc._id)}`);
    revalidatePath(`/academic/batches/${String(batch._id)}`);
  } catch (revalError) {
    console.error("Path revalidation warning:", revalError);
  }

  return JSON.parse(JSON.stringify({ success: true, student: studentDoc, enrollment }));
}

export async function rejectDiscountRequest(requestId: string, adminNotes?: string) {
  const actor = await requirePermission("students", "write");
  if (!["admin", "super_admin"].includes(actor.role)) {
    throw new Error("Forbidden: Only Admins or Super Admins can reject discount requests.");
  }
  await connectToDatabase();
  const request = await AdmissionDiscountRequest.findById(requestId);
  if (!request) throw new Error("Discount request not found.");

  request.status = "Rejected";
  request.adminNotes = adminNotes?.trim() || "Discount request rejected.";
  request.reviewedBy = {
    email: actor.email.toLowerCase(),
    name: actor.name || "",
    date: new Date(),
  };
  await request.save();

  if (request.student) {
    const student = await Student.findById(request.student);
    if (student && student.status === "Discount Requested") {
      const enrollmentsCount = await Enrollment.countDocuments({ student: student._id });
      if (enrollmentsCount === 0) {
        student.status = "Inactive";
        await student.save();
      }
    }
  }

  revalidatePath("/students");
  return { success: true };
}

export async function getAdmissionDiscountRequests() {
  const actor = await getCurrentAdminProfile();
  if (!actor || !["admin", "super_admin"].includes(actor.role)) throw new Error("Unauthorized.");
  await connectToDatabase();
  return JSON.parse(JSON.stringify(await AdmissionDiscountRequest.find().populate("course", "title code").populate("batch", "batchName batchCode").sort({ createdAt: -1 }).limit(200).lean()));
}

export async function getAdmissionDiscountRequestForUse(id: string) {
  const actor = await getCurrentAdminProfile();
  if (!actor) throw new Error("Unauthorized.");
  await connectToDatabase();
  const request = await AdmissionDiscountRequest.findById(id).populate("course", "title code").populate("batch", "batchName batchCode").lean();
  if (!request || request.status !== "Approved") throw new Error("Approved discount request not found.");
  if (request.requestedBy.email !== actor.email.toLowerCase() && !["admin", "super_admin"].includes(actor.role)) throw new Error("You cannot use this discount request.");
  return JSON.parse(JSON.stringify(request));
}

export async function reviewAdmissionDiscountRequest(id: string, decision: "Approved" | "Rejected", approvedAmount = 0, adminNotes = "") {
  const actor = await getCurrentAdminProfile();
  if (!actor || !["admin", "super_admin"].includes(actor.role)) throw new Error("Unauthorized.");
  await connectToDatabase();
  const request = await AdmissionDiscountRequest.findById(id).populate("course", "defaultFee");
  if (!request || request.status !== "Pending") throw new Error("Pending discount request not found.");
  const amount = Number(approvedAmount);
  if (decision === "Approved" && (!Number.isFinite(amount) || amount <= 0 || amount > request.requestedAmount || amount > Number((request.course as unknown as {defaultFee:number}).defaultFee || 0))) throw new Error("Approved amount must be positive and cannot exceed the requested discount or course fee.");
  request.status = decision;
  request.approvedAmount = decision === "Approved" ? amount : 0;
  request.adminNotes = adminNotes.trim();
  request.reviewedBy = { email: actor.email.toLowerCase(), name: actor.name || "", date: new Date() };
  await request.save();
  revalidatePath("/students");
  return { success: true };
}

// ==========================================
// UPDATE STUDENT PROFILE
// ==========================================

export async function updateStudent(
  id: string,
  data: {
    fullName?: string;
    phone?: string;
    email?: string;
    profileImageUrl?: string;
    guardianName?: string;
    guardianPhone?: string;
    address?: string;
    notes?: string;
    status?: "Active" | "Inactive" | "Archived" | "Discount Requested";
  }
) {
  const actor = await requirePermission("students", "write");
  await connectToDatabase();

  const student = await Student.findById(id);
  if (!student) throw new Error("Student not found");

  if (data.fullName !== undefined) student.fullName = data.fullName.trim();
  if (data.phone !== undefined) student.phone = data.phone.trim();
  if (data.email !== undefined) student.email = data.email.trim().toLowerCase();
  if (data.profileImageUrl !== undefined) student.profileImageUrl = data.profileImageUrl.trim();
  if (data.guardianName !== undefined) student.guardianName = data.guardianName.trim();
  if (data.guardianPhone !== undefined)
    student.guardianPhone = data.guardianPhone.trim();
  if (data.address !== undefined) student.address = data.address.trim();
  if (data.notes !== undefined) student.notes = data.notes.trim();
  if (data.status !== undefined) student.status = data.status;

  await student.save();

  await logActivityAndNotify({
    actor,
    action: "UPDATE_STUDENT",
    module: "students",
    resourceId: String(student._id),
    resourceName: student.fullName,
    details: `Updated profile for student ${student.fullName} (${student.studentId})`,
  });

  revalidatePath("/students");
  return JSON.parse(JSON.stringify(student));
}

export async function deleteStudent(id: string) {
  const actor = await getCurrentAdminProfile();
  if (!actor || !["admin", "super_admin"].includes(actor.role)) {
    throw new Error("Only an admin or super admin can delete a student.");
  }
  await connectToDatabase();

  const student = await Student.findById(id).select("_id studentId fullName");
  if (!student) throw new Error("Student not found.");

  const [hasEnrollment, hasPayment, hasFreeAdmission] = await Promise.all([
    Enrollment.exists({ student: student._id }),
    Payment.exists({ student: student._id }),
    FreeBatchAdmission.exists({ student: student._id }),
  ]);
  if (hasEnrollment || hasPayment || hasFreeAdmission) {
    throw new Error("This student has admission or payment history. Archive the student to preserve those records.");
  }

  await Student.deleteOne({ _id: student._id });
  await logActivityAndNotify({
    actor,
    action: "DELETE_STUDENT",
    module: "students",
    resourceId: String(student._id),
    resourceName: student.fullName,
    details: `Deleted student ${student.fullName} (${student.studentId}). No enrollment or payment history was present.`,
  });
  revalidatePath("/students");
  revalidatePath(`/students/${id}`);
  return { success: true };
}

// ==========================================
// UPDATE ENROLLMENT (DISCOUNT CORRECTION)
// ==========================================

export async function updateEnrollment(
  enrollmentId: string,
  data: {
    discount?: number;
    status?: "Active" | "Completed" | "Dropped" | "Suspended";
    correctionReason: string;
  }
) {
  const actor = await requirePermission("students", "write");
  await connectToDatabase();

  const enrollment = await Enrollment.findById(enrollmentId).populate("student", "fullName");
  if (!enrollment) throw new Error("Enrollment not found");

  if (!data.correctionReason?.trim()) {
    throw new Error("A reason is strictly required for enrollment and financial corrections.");
  }

  if (data.discount !== undefined) {
    enrollment.discount = Math.max(0, Number(data.discount));
    enrollment.finalPayableAmount = Math.max(
      0,
      Math.max(0, enrollment.agreedFee - enrollment.discount) + Number(enrollment.registrationFee || 0) + Number(enrollment.idCardFee || 0)
    );
    enrollment.remainingDue = Math.max(
      0,
      enrollment.finalPayableAmount - enrollment.totalCollectedAmount
    );
  }

  if (data.status !== undefined) enrollment.status = data.status;

  await enrollment.save();

  if (data.discount !== undefined) {
    const batch = await Batch.findById(enrollment.batch).select("instructorPayoutType instructorPayoutValue").lean();
    if (batch?.instructorPayoutType === "percentage") {
      const [[feeTotals], existingEntries] = await Promise.all([
        Enrollment.aggregate([
          { $match: { batch: enrollment.batch, status: { $ne: "Dropped" } } },
          { $group: { _id: null, totalPayable: { $sum: "$finalPayableAmount" } } },
        ]),
        CommissionEntry.find({ batch: enrollment.batch, payoutType: "percentage" })
          .select("commissionEarned")
          .lean(),
      ]);
      const targetTotal = Math.round(((feeTotals?.totalPayable || 0) * batch.instructorPayoutValue / 100) * 100) / 100;
      const earnedSoFar = existingEntries.reduce((sum, entry) => sum + (entry.commissionEarned || 0), 0);
      const delta = Math.round((targetTotal - earnedSoFar) * 100) / 100;
      const pendingEntry = delta !== 0 ? await CommissionEntry.findOne({
        batch: enrollment.batch,
        payoutType: "percentage",
        settlementId: null,
        paidAmount: 0,
        status: "earned",
      }) : null;
      if (pendingEntry) {
        pendingEntry.commissionEarned = Math.max(0, pendingEntry.commissionEarned + delta);
        pendingEntry.remainingCommission = Math.max(0, pendingEntry.commissionEarned - pendingEntry.paidAmount);
        await pendingEntry.save();
      }
    }
  }

  await logActivityAndNotify({
    actor,
    action: "CORRECT_ENROLLMENT",
    module: "students",
    resourceId: String(enrollment._id),
    resourceName: enrollment.enrollmentId,
    details: `Updated enrollment ${enrollment.enrollmentId}. Reason: "${data.correctionReason}". New payable: ৳${enrollment.finalPayableAmount}, Remaining: ৳${enrollment.remainingDue}`,
  });

  revalidatePath("/students");
  revalidatePath("/academic/batches");
  return JSON.parse(JSON.stringify(enrollment));
}
