import { formatDate } from '@/utils/formatters';
import { previewVisitDates } from '@/utils/visitPlan';

interface Props {
  kind: 'AMC' | 'WARRANTY';
  start: string;
  end: string;
  visits: number;
  firstVisit?: string;
}

/** "Visits will be planned on ...": the same dates the server makes when the form is saved. */
export function VisitDatesPreview({ kind, start, end, visits, firstVisit }: Props) {
  const { dates, problem } = previewVisitDates(kind, start, end, visits, firstVisit);
  if (problem) {
    return (
      <div role="alert" style={{ fontSize: 'var(--text-xs)', color: 'var(--color-error-text)' }}>
        {problem}
      </div>
    );
  }
  if (dates.length === 0) return null;
  const shown = dates.slice(0, 12);
  return (
    <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-secondary)' }}>
      <strong>{dates.length === 1 ? 'Visit planned on: ' : 'Visits planned on: '}</strong>
      {shown.map((d) => formatDate(d)).join(', ')}
      {dates.length > shown.length ? ` and ${dates.length - shown.length} more` : ''}
    </div>
  );
}
