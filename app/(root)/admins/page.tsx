import { getAllAdmins } from "@/lib/actions/admin.actions";
import AdminsClient from "./components/AdminsClient";
import { redirect } from "next/navigation";
import { getCurrentAdminProfile } from "@/lib/auth-guard";
import { getAccounts } from "@/lib/actions/account.actions";
import type { IAccount } from "@/types";

export const dynamic = "force-dynamic";

export default async function AdminsPage() {
  const admin = await getCurrentAdminProfile();
  if (!admin) redirect("/sign-in");
  if (admin.role !== "super_admin") redirect("/access-denied");

  const [data, accounts] = await Promise.all([getAllAdmins(), getAccounts()]);
  return <AdminsClient initialAdmins={data.admins} cashDrawers={accounts.filter((account: IAccount) => account.type === "Cash" && account.isActive)} />;
}
