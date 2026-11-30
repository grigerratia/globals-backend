export function normalizePhoneDigits(raw) {
  if (!raw) return null;
  let digits = String(raw).replace(/\D/g, '');
  if (!digits || digits.length < 7) return null;

  if (digits.startsWith('00')) {
    digits = digits.slice(2);
  }

  // Error común: +58 0414... -> 580414... (13 dígitos)
  if (digits.startsWith('580') && digits.length === 13) {
    digits = `58${digits.slice(3)}`;
  }

  // Formato local con 0 inicial: 04141234567 / 0293... (11 dígitos)
  if (digits.startsWith('0') && digits.length === 11) {
    digits = `58${digits.slice(1)}`;
  }

  // Formato local sin 0 inicial: 4141234567 (10 dígitos móvil/fijo VE)
  if (digits.length === 10 && (digits.startsWith('4') || digits.startsWith('2'))) {
    digits = `58${digits}`;
  }

  return digits;
}

export function normalizePhoneVE(raw) {
  return normalizePhoneDigits(raw);
}

export function toWhatsAppJid(raw) {
  if (!raw) return null;
  const str = String(raw).trim();
  if (str.includes('@s.whatsapp.net') || str.includes('@lid')) return str;

  const digits = normalizePhoneDigits(str);
  if (!digits) return null;
  return `${digits}@s.whatsapp.net`;
}
