"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";

import { verifyPassword } from "@/lib/passwords";
import { prisma } from "@/lib/prisma";

function asString(value: FormDataEntryValue | null) {
  if (typeof value !== "string") return "";
  return value.trim();
}

function revalidateAll() {
  revalidatePath("/", "layout");
}

export type SignInState = { error: string } | null;

/**
 * Signs a user in.
 *
 * Returns the problem rather than throwing. A thrown error inside a server
 * action is masked by Next in production and lands on the app-wide error
 * boundary, so a simple mistyped password appeared to staff as
 * "Something went wrong on this page" with no hint that it was the password.
 * Returning state lets the form show a plain message in place.
 */
export async function signInDemo(_previous: SignInState, formData: FormData): Promise<SignInState> {
  const email = asString(formData.get("email")).toLowerCase();
  const password = asString(formData.get("password"));

  if (!email || !password) {
    return { error: "Enter both your email and password." };
  }

  const user = await prisma.user.findUnique({
    where: { email },
    include: {
      store: true,
      staffMember: true
    }
  });

  // Called out separately: a deactivated account looks identical to a wrong
  // password otherwise, and staff would keep retrying a password that can
  // never work.
  if (user && !user.isActive) {
    return { error: "This account has been deactivated. Ask an admin to re-enable it." };
  }

  if (!user || !user.passwordHash || !verifyPassword(password, user.passwordHash)) {
    return { error: "That email and password don't match an account. Check for typos and try again." };
  }

  const cookieStore = await cookies();
  const userStoreSlug = user.store?.slug || "curve";
  cookieStore.set("ib-demo-auth", "true");
  cookieStore.set("ib-demo-user-id", user.id);
  cookieStore.set("ib-demo-role", user.role);
  cookieStore.set("ib-demo-store", userStoreSlug);
  cookieStore.set("ib-demo-stylist", user.role === "STYLIST" ? user.staffMember?.fullName || user.fullName : "");
  // Never inherit a role preview left behind by a previous session on this browser.
  cookieStore.delete("ib-demo-preview-role");
  cookieStore.delete("ib-demo-preview-stylist");

  revalidateAll();
  redirect(user.role === "STYLIST" ? `/${userStoreSlug}/stylists` : `/${userStoreSlug}/dashboard`);
}

export async function signOutDemo() {
  const cookieStore = await cookies();
  cookieStore.delete("ib-demo-auth");
  cookieStore.delete("ib-demo-user-id");
  cookieStore.delete("ib-demo-role");
  cookieStore.delete("ib-demo-store");
  cookieStore.delete("ib-demo-stylist");
  cookieStore.delete("ib-demo-preview-role");
  cookieStore.delete("ib-demo-preview-stylist");

  revalidateAll();
  redirect("/login");
}
