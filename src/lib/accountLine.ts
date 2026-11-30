// src/lib/accountLine.ts — what the sidebar's account line says: the login new agents start on
// and whether it is signed in. Never a count of logins.
import { DEFAULT_ACCOUNT, type AccountInfo } from "./accounts";

export type AccountLineView = {
  name: string;
  sub: "Signed in" | "Not signed in" | "Could not check" | "";
  warn: boolean;
  action: "sign-in" | "retry" | null;
};

export function accountLineView(st: { accounts: AccountInfo[]; preferred: string } | null, failed: boolean): AccountLineView {
  const a = st?.accounts.find((x) => x.id === (st.preferred || DEFAULT_ACCOUNT));
  const name = !st ? "" : a?.email ?? "Claude";
  if (failed) return { name, sub: "Could not check", warn: false, action: "retry" };
  if (!st) return { name, sub: "", warn: false, action: null };
  if (!a?.loggedIn) return { name, sub: "Not signed in", warn: true, action: "sign-in" };
  return { name, sub: "Signed in", warn: false, action: null };
}
