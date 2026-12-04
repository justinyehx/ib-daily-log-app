"use client";

import { useActionState } from "react";

import { signInDemo, type SignInState } from "@/lib/server/auth-actions";

type LoginFormProps = {
  stores: { slug: string; name: string; stylists: string[] }[];
};

export function LoginForm({ stores: _ }: LoginFormProps) {
  // The action returns its error instead of throwing, so a wrong password shows
  // here rather than falling through to the app-wide "Something went wrong" page.
  const [state, formAction, isPending] = useActionState<SignInState, FormData>(signInDemo, null);

  return (
    <form action={formAction} className="settings-form">
      <label className="settings-field">
        Email
        <input
          autoComplete="username"
          name="email"
          placeholder="name@example.com"
          required
          type="email"
        />
      </label>

      <label className="settings-field">
        Password
        <input
          autoComplete="current-password"
          name="password"
          placeholder="Password"
          required
          type="password"
        />
      </label>

      {state?.error ? (
        <p className="login-error" role="alert">
          {state.error}
        </p>
      ) : null}

      <div className="settings-actions">
        <button className="button" disabled={isPending} type="submit">
          {isPending ? "Signing in..." : "Sign in"}
        </button>
      </div>
    </form>
  );
}
