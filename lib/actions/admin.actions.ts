"use server";

import Admin from "@/lib/database/models/admin.model";
import Account from "@/lib/database/models/account.model";
import { connectToDatabase } from "@/lib/database";
import {
  getCurrentAdminProfile,
  requireSuperAdmin,
  resolveEffectivePermissions,
  resolveEffectiveGranularPermissions,
  logActivityAndNotify,
} from "@/lib/auth-guard";
import { AdminRole, GranularPermissions, IAdminUser, ModulePermissions } from "@/types";
import { revalidatePath } from "next/cache";

export const checkIsAdmin = async (): Promise<boolean> => {
  try {
    const profile = await getCurrentAdminProfile();
    return !!profile;
  } catch (error) {
    console.error("Error checking admin status:", error);
    return false;
  }
};

export const getCurrentAdmin = async (): Promise<IAdminUser | null> => {
  return await getCurrentAdminProfile();
};

export const getAllAdmins = async (): Promise<{ success: boolean; admins: IAdminUser[] }> => {
  try {
    await requireSuperAdmin();
    await connectToDatabase();

    const rawAdmins = await Admin.find({}).sort({ createdAt: -1 }).lean();

    const admins: IAdminUser[] = rawAdmins.map((a) => {
      const role = (a.role as AdminRole) || "custom";
      return {
        _id: String(a._id),
        email: a.email,
        name: a.name || "",
        role,
        assignedCashDrawerId: a.assignedCashDrawerId ? String(a.assignedCashDrawerId) : undefined,
        permissions: resolveEffectivePermissions(role, a.permissions),
        granularPermissions: resolveEffectiveGranularPermissions(role, a.granularPermissions),
        isActive: a.isActive !== false,
        createdAt: a.createdAt,
        updatedAt: a.updatedAt,
      };
    });

    return { success: true, admins: JSON.parse(JSON.stringify(admins)) };
  } catch (error) {
    console.error("Error getting admins:", error);
    throw error;
  }
};

export const addAdmin = async (data: {
  email: string;
  name?: string;
  role?: AdminRole;
  permissions?: Partial<ModulePermissions>;
  granularPermissions?: GranularPermissions;
  assignedCashDrawerId?: string;
}) => {
  try {
    const actor = await requireSuperAdmin();
    await connectToDatabase();

    const normalizedEmail = data.email.toLowerCase().trim();
    const existingAdmin = await Admin.findOne({ email: normalizedEmail });
    if (existingAdmin) throw new Error("Administrator with this email already exists");

    const role: AdminRole = data.role || "custom";
    if (!["super_admin", "instructor", "pro", "custom"].includes(role)) {
      throw new Error("Choose one of the supported administrator roles.");
    }
    const assignedCashDrawerId = await validateCashDrawerAssignment(role, data.assignedCashDrawerId);

    const newAdmin = await Admin.create({
      email: normalizedEmail,
      name: data.name?.trim() || "",
      role,
      assignedCashDrawerId,
      permissions: role === "custom" ? data.permissions || {} : {},
      granularPermissions: role === "custom" ? data.granularPermissions || {} : {},
      isActive: true,
    });

    await logActivityAndNotify({
      actor,
      action: "CREATE_ADMIN",
      module: "admins",
      resourceId: String(newAdmin._id),
      resourceName: normalizedEmail,
      details: `Added new ${role} account for ${normalizedEmail}`,
    });

    revalidatePath("/admins");
    return { success: true, admin: JSON.parse(JSON.stringify(newAdmin)) };
  } catch (error) {
    console.error("Error adding admin:", error);
    throw error;
  }
};

export const updateAdminRoleAndPermissions = async (
  adminId: string,
  data: {
    name?: string;
    role: AdminRole;
    permissions?: Partial<ModulePermissions>;
    granularPermissions?: GranularPermissions;
    assignedCashDrawerId?: string;
    isActive?: boolean;
  }
) => {
  try {
    const actor = await requireSuperAdmin();
    await connectToDatabase();

    const targetAdmin = await Admin.findById(adminId);
    if (!targetAdmin) throw new Error("Administrator not found");
    if (!["super_admin", "instructor", "pro", "custom"].includes(data.role)) {
      throw new Error("Choose one of the supported administrator roles.");
    }
    const assignedCashDrawerId = await validateCashDrawerAssignment(data.role, data.assignedCashDrawerId);

    // Safeguard: Check if demoting the last super admin
    if (targetAdmin.role === "super_admin" && data.role !== "super_admin") {
      const superAdminCount = await Admin.countDocuments({ role: "super_admin" });
      if (superAdminCount <= 1) {
        throw new Error("Cannot demote the only remaining Super Administrator.");
      }
    }

    if (data.name !== undefined) targetAdmin.name = data.name.trim();
    targetAdmin.role = data.role;
    targetAdmin.assignedCashDrawerId = assignedCashDrawerId || undefined;
    if (data.role !== "custom") {
      targetAdmin.permissions = {};
      targetAdmin.granularPermissions = {};
    } else {
      if (data.permissions !== undefined) targetAdmin.permissions = data.permissions;
      if (data.granularPermissions !== undefined) targetAdmin.granularPermissions = data.granularPermissions;
    }
    if (data.isActive !== undefined) targetAdmin.isActive = data.isActive;

    await targetAdmin.save();

    await logActivityAndNotify({
      actor,
      action: "UPDATE_ADMIN_ROLE",
      module: "admins",
      resourceId: String(targetAdmin._id),
      resourceName: targetAdmin.email,
      details: `Updated role of ${targetAdmin.email} to ${data.role}`,
    });

    revalidatePath("/admins");
    return { success: true };
  } catch (error) {
    console.error("Error updating admin role:", error);
    throw error;
  }
};

async function validateCashDrawerAssignment(role: AdminRole, accountId?: string) {
  if (role !== "pro") return null;
  if (!accountId) throw new Error("Assign a cash drawer to every PRO account.");
  if (!/^[a-f\d]{24}$/i.test(accountId)) throw new Error("Select a valid cash drawer for this PRO account.");
  const account = await Account.findOne({ _id: accountId, type: "Cash", isActive: true }).select("_id").lean();
  if (!account) throw new Error("The assigned cash drawer must be active and have Cash type.");
  return String(account._id);
}

export const removeAdmin = async (adminId: string) => {
  try {
    const actor = await requireSuperAdmin();
    await connectToDatabase();

    const adminToRemove = await Admin.findById(adminId);
    if (!adminToRemove) throw new Error("Administrator not found");

    // Don't allow removing yourself
    if (adminToRemove.email.toLowerCase() === actor.email.toLowerCase()) {
      throw new Error("Cannot remove your own administrator account.");
    }

    // Safeguard: Don't allow removing the last super admin
    if (adminToRemove.role === "super_admin") {
      const superAdminCount = await Admin.countDocuments({ role: "super_admin" });
      if (superAdminCount <= 1) {
        throw new Error("Cannot delete the only remaining Super Administrator.");
      }
    }

    await Admin.findByIdAndDelete(adminId);

    await logActivityAndNotify({
      actor,
      action: "DELETE_ADMIN",
      module: "admins",
      resourceId: adminId,
      resourceName: adminToRemove.email,
      details: `Removed admin access for ${adminToRemove.email}`,
    });

    revalidatePath("/admins");
    return { success: true };
  } catch (error) {
    console.error("Error removing admin:", error);
    throw error;
  }
};
