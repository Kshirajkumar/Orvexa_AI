import currentManifest from '../../../../packages/extraction-contracts/official_itr_ay2026_fields.json';
import priorManifest from '../../../../packages/extraction-contracts/official_itr_ay2025_fields.json';

export const CURRENT_SUPPORTED_ASSESSMENT_YEAR = currentManifest.assessmentYear;

export const SUPPORTED_ASSESSMENT_YEARS: string[] = Array.from(
  new Set([currentManifest.assessmentYear, priorManifest.assessmentYear]),
).sort();

export function assessmentYearLabel(assessmentYear: string): string {
  const financialYear = financialYearForAssessmentYear(assessmentYear);
  return `AY ${assessmentYear} (FY ${financialYear})`;
}

export function officialManifestForAssessmentYear(assessmentYear: string) {
  if (assessmentYear === currentManifest.assessmentYear) return currentManifest;
  if (assessmentYear === priorManifest.assessmentYear) return priorManifest;
  throw new Error(`Unsupported assessment year: ${assessmentYear}`);
}

export function financialYearForAssessmentYear(assessmentYear: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(assessmentYear);
  if (!match) return assessmentYear;
  const startYear = Number(match[1]) - 1;
  return `${startYear}-${match[1].slice(2)}`;
}

export function currentCalendarPeriod(date = new Date()): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

export function recentCalendarPeriods(count = 6, date = new Date()): Array<{ value: string; label: string }> {
  const periods: Array<{ value: string; label: string }> = [];
  const cursor = new Date(date.getFullYear(), date.getMonth(), 1);
  for (let index = 0; index < count; index += 1) {
    const value = currentCalendarPeriod(cursor);
    periods.push({ value, label: cursor.toLocaleDateString(undefined, { month: 'long', year: 'numeric' }) });
    cursor.setMonth(cursor.getMonth() - 1);
  }
  return periods;
}
