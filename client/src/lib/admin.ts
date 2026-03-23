const ADMIN_EMAIL = "denkabeats@gmail.com";

export function isAdminEmail(email: string | null | undefined): boolean {
  return String(email ?? "").toLowerCase() === ADMIN_EMAIL;
}
