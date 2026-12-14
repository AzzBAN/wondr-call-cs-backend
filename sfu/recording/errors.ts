// Error labels for logs. Node's fs/spawn messages embed file paths (plaintext recording locations),
// so recording code logs only the error code (ENOSPC, EACCES…) or the error class name.
export function errorLabel(err: unknown): string {
  if (err && typeof err === "object") {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) return code;
    if (err instanceof Error) return err.name;
  }
  return "error";
}
