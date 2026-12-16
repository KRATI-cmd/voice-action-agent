/** A dropped connection, as Node reports it (also nested under `cause`, which is where fetch puts it). */
export function isNetworkError(error: unknown): boolean {
  const e = error as { code?: unknown; message?: string; cause?: unknown } | null;
  const text = `${typeof e?.code === "string" ? e.code : ""} ${e?.message ?? ""}`;
  if (/ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR|fetch failed|socket hang up|network/i.test(text)) return true;
  return e?.cause ? isNetworkError(e.cause) : false;
}
