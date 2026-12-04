function normalizeWhatsAppDigits(value) {
  if (typeof value !== 'string') return '';
  const digits = value.replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
  if (digits.startsWith('91') && digits.length !== 10) return '';
  return digits.length >= 7 && digits.length <= 15 ? digits : '';
}

function findUniquePhoneMatch(clients, senderPhone) {
  const senderDigits = normalizeWhatsAppDigits(senderPhone);
  if (!senderDigits) return null;
  const matches = (Array.isArray(clients) ? clients : []).filter((client) => (
    normalizeWhatsAppDigits(client?.phone) === senderDigits
  ));
  if (matches.length !== 1) return null;
  return { id: matches[0].id, name: matches[0].name };
}

module.exports = { normalizeWhatsAppDigits, findUniquePhoneMatch };
