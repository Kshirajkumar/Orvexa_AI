function dateAtOffset(days = 0, hours = 0) {
  const value = new Date(Date.now() + (days * 86400000) + (hours * 3600000));
  return value;
}

function isoDateOffset(days = 0) {
  return dateAtOffset(days).toISOString().slice(0, 10);
}

function isoDateTimeOffset(days = 0, hours = 0) {
  return dateAtOffset(days, hours).toISOString();
}

function currentYear() {
  return new Date().getUTCFullYear();
}

module.exports = { dateAtOffset, isoDateOffset, isoDateTimeOffset, currentYear };
