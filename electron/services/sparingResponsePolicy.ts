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

/**
 * True when a SPARING/KLHK response should NOT trigger a WhatsApp alert:
 * - normal success (`status: true`, including nested desc JSON)
 * - duplicate / already-sent acceptance messages
 *
 * Any other body (auth errors, validation failures, unexpected text, transport errors)
 * is considered anomalous and may be notified.
 */
export function isSparingNormalQuietResponse(response: string | null | undefined): boolean {
  if (response == null) return false;
  const raw = String(response).trim();
  if (!raw) return false;

  if (isSparingAlreadyAcceptedResponse(raw)) return true;

  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      if (parsed.status === true) return true;

      const desc = parsed.desc;
      if (desc != null) {
        const descStr = String(desc);
        if (isSparingAlreadyAcceptedResponse(descStr)) return true;
        try {
          const inner = JSON.parse(descStr);
          if (inner && typeof inner === 'object' && inner.status === true) return true;
        } catch {
          // desc is plain text — already checked above
        }
      }
    }
  } catch {
    // non-JSON body: only quiet when it matches duplicate phrasing
  }

  return false;
}
