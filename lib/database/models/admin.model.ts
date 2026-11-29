import mongoose, { Schema, Document } from "mongoose";
import { AdminRole, ModulePermissions } from "@/types";

export interface IAdmin extends Document {
  email: string;
  name?: string;
  role: AdminRole;
  employeeId?: string;
  assignedCashDrawerId?: string;
  permissions?: Partial<ModulePermissions>;
  granularPermissions?: Record<string, boolean>;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const AdminSchema: Schema = new Schema(
  {
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },
    name: {
      type: String,
      trim: true,
      default: "",
    },
    role: {
      type: String,
      enum: [
        "super_admin",
        "admin",
        "instructor",
        "pro",
        "receptionist",
        "accountant",
        "staff",
        "engineer",
        "editor",
        "moderator",
        "viewer",
        "custom",
      ],
      default: "custom",
    },
    employeeId: {
      type: String,
      trim: true,
    },
    assignedCashDrawerId: { type: Schema.Types.ObjectId, ref: "Account", default: null },
    permissions: {
      type: Map,
      of: String,
      default: {},
    },
    granularPermissions: {
      type: Map,
      of: Boolean,
      default: {},
    },
    isActive: {
      type: Boolean,
      default: true,
    },
  },
  {
    timestamps: true,
  }
);

AdminSchema.index({ createdAt: -1 });

const Admin = mongoose.models.Admin || mongoose.model<IAdmin>("Admin", AdminSchema);

export default Admin;
