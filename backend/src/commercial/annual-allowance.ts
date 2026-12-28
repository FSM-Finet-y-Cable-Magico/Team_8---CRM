import { todayDateOnly } from '../common/date-rules';

export const ANNUAL_LIMIT = 3;
export function annualWindow() {
  const year = Number(todayDateOnly().slice(0, 4));
  return { year, start: new Date(`${year}-01-01T00:00:00-03:00`), end: new Date(`${year + 1}-01-01T00:00:00-03:00`) };
}
