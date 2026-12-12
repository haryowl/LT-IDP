/**
 * KLHK SPARING sometimes returns status:false with a "duplicate / already sent"
 * description after the data was already stored (e.g. client timeout then retry,
 * or overlapping queue + scheduler). Those must be treated as success so we do
 * not keep resending forever.
 */
export function isSparingAlreadyAcceptedResponse(desc: string | null | undefined): boolean {
  if (!desc) return false;
  const text = String(desc).toLowerCase();
  return (
    text.includes('duplikasi') ||
    text.includes('sudah terkirim') ||
    text.includes('data sudah terkirim') ||
    text.includes('already sent') ||
    text.includes('already exists') ||
    text.includes('duplicate')
  );
}

/** Read HTTP status from a logged response JSON or `HTTP 502: ...` / `Send failed: HTTP 502: ...` text. */
export function extractSparingHttpStatus(response: string | null | undefined): number | null {
  if (response == null) return null;
  const raw = String(response).trim();
  if (!raw) return null;

  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      const n = Number((parsed as any).httpStatus);
      if (Number.isFinite(n) && n > 0) return n;
    }
  } catch {
    // plain text
  }

  const m = raw.match(/\bHTTP\s+(\d{3})\b/i);
  if (m) {
    const n = Number(m[1]);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

/**
 * True when a SPARING/KLHK response should NOT trigger a WhatsApp alert:
 * - normal success (`status: true`, including nested desc JSON)
 * - duplicate / already-sent acceptance messages
 *
 * Non-2xx HTTP (401/500/502/…) is never quiet unless the body is a known
 * duplicate/already-sent acceptance (KLHK sometimes returns that on HTTP 400).
 *
 * Any other body (auth errors, validation failures, unexpected text, transport errors)
 * is considered anomalous and may be notified.
 */
export function isSparingNormalQuietResponse(response: string | null | undefined): boolean {
  if (response == null) return false;
  const raw = String(response).trim();
  if (!raw) return false;

  const httpStatus = extractSparingHttpStatus(raw);
  const httpOk = httpStatus == null || (httpStatus >= 200 && httpStatus < 300);

  if (isSparingAlreadyAcceptedResponse(raw)) return true;

  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      const desc = parsed.desc;
      if (desc != null) {
        const descStr = String(desc);
        if (isSparingAlreadyAcceptedResponse(descStr)) return true;
      }

      // Non-2xx HTTP is never a quiet success (except duplicate handled above).
      if (!httpOk) return false;

      if (parsed.status === true) return true;

      if (desc != null) {
        const descStr = String(desc);
        try {
          const inner = JSON.parse(descStr);
          if (inner && typeof inner === 'object' && inner.status === true) return true;
        } catch {
          // desc is plain text — already checked above
        }
      }
    }
  } catch {
    // non-JSON body: only quiet when it matches duplicate phrasing (above)
    if (!httpOk) return false;
  }

  return false;
}
