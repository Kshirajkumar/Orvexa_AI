/**
 * Shared file-signature validation and CSV formula-injection neutralization.
 */

const CSV_FORMULA_PREFIX_PATTERN = /^[=+\-@\t\r]/;

let nodeRs = null;
try {
  nodeRs = require('../orvexa_node_rs');
} catch {
  nodeRs = null;
}

function isSafeOfficeZip(buffer, requiredEntries = []) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return false;
  if (buffer[0] !== 0x50 || buffer[1] !== 0x4b || buffer[2] !== 0x03 || buffer[3] !== 0x04) {
    return false;
  }
  if (buffer.includes(Buffer.from('vbaProject.bin'))) return false;
  return requiredEntries.every((entry) => buffer.includes(Buffer.from(entry)));
}

function matchesFileSignature(fileType, buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return false;
  if (nodeRs && typeof nodeRs.matchesFileSignature === 'function' && fileType !== 'JSON') {
    return nodeRs.matchesFileSignature(fileType, buffer);
  }
  const startsWith = (...bytes) => bytes.every((byte, index) => buffer[index] === byte);
  switch (fileType) {
    case 'PDF':
      return buffer.subarray(0, 5).toString('ascii') === '%PDF-';
    case 'PNG':
      return startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
    case 'JPG':
    case 'JPEG':
      return startsWith(0xff, 0xd8, 0xff);
    case 'WEBP':
      return buffer.subarray(0, 4).toString('ascii') === 'RIFF'
        && buffer.subarray(8, 12).toString('ascii') === 'WEBP';
    case 'XLS':
    case 'DOC':
      return startsWith(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1);
    case 'XLSX':
      return isSafeOfficeZip(buffer, ['xl/workbook.xml']);
    case 'DOCX':
      return isSafeOfficeZip(buffer, ['[Content_Types].xml', 'word/document.xml']);
    case 'CSV':
    case 'OTHER':
      try {
        return !buffer.includes(0) && new TextDecoder('utf-8', { fatal: true }).decode(buffer).length > 0;
      } catch {
        return false;
      }
    case 'JSON':
      try {
        const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer));
        return Boolean(parsed) && typeof parsed === 'object';
      } catch {
        return false;
      }
    default:
      return false;
  }
}

function sanitizeCsvCell(cell) {
  if (typeof cell !== 'string' || !cell.length) return cell;
  if (cell.startsWith('"') && cell.endsWith('"') && cell.length >= 2) {
    const inner = cell.slice(1, -1);
    if (CSV_FORMULA_PREFIX_PATTERN.test(inner)) {
      return `"'${inner}"`;
    }
    return cell;
  }
  return CSV_FORMULA_PREFIX_PATTERN.test(cell) ? `'${cell}` : cell;
}

/**
 * Neutralize spreadsheet formula prefixes (=, +, -, @, tab, CR) in UTF-8 CSV
 * buffers so opening exported/downloaded CSVs in Excel cannot execute formulas.
 */
function sanitizeCsvFormulaBuffer(buffer) {
  if (!Buffer.isBuffer(buffer)) return buffer;
  if (nodeRs && typeof nodeRs.sanitizeCsvFormulaBuffer === 'function') {
    return nodeRs.sanitizeCsvFormulaBuffer(buffer);
  }
  const text = new TextDecoder('utf-8', { fatal: false }).decode(buffer);
  const lines = text.split(/\r?\n/);
  const sanitizedLines = lines.map((line) => {
    if (!line) return line;
    const cells = [];
    let current = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          current += '""';
          i += 1;
        } else {
          inQuotes = !inQuotes;
          current += ch;
        }
      } else if (ch === ',' && !inQuotes) {
        cells.push(sanitizeCsvCell(current));
        current = '';
      } else {
        current += ch;
      }
    }
    cells.push(sanitizeCsvCell(current));
    return cells.join(',');
  });
  return Buffer.from(sanitizedLines.join('\n'), 'utf8');
}

module.exports = {
  isSafeOfficeZip,
  matchesFileSignature,
  sanitizeCsvCell,
  sanitizeCsvFormulaBuffer,
};
