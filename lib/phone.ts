/**
 * Numéros de téléphone : liens d'appel et WhatsApp.
 * Les numéros français (06…, 07…, 01…) sont convertis au format international 33….
 */
export function phoneDigits(raw: string | null | undefined): string {
  if (!raw) return "";
  const s = raw.trim();
  const plus = s.startsWith("+") || s.startsWith("00");
  let d = s.replace(/\D/g, "");
  if (s.startsWith("00")) d = d.slice(2);
  if (!plus) {
    if (d.length === 10 && d.startsWith("0")) d = "33" + d.slice(1);
    else if (d.length === 9 && /^[67]/.test(d)) d = "33" + d;
  }
  return d;
}

export function telHref(raw: string | null | undefined): string | null {
  const s = (raw ?? "").replace(/[^\d+]/g, "");
  return s.replace(/\D/g, "").length >= 6 ? `tel:${s}` : null;
}

export function whatsappHref(raw: string | null | undefined): string | null {
  const d = phoneDigits(raw);
  return d.length >= 8 && d.length <= 15 ? `https://wa.me/${d}` : null;
}
