/**
 * how many cards the swoop picker puts in a row.
 *
 * `fit` is how many cards fit side by side. a group that fits in one row takes
 * one row; a bigger one is spread over as few rows as it needs, each as full as
 * the others, so four cards where three fit are two rows of two and never three
 * and one.
 */
export function pickerColumns(count: number, fit: number): number {
  const most = Math.max(1, Math.floor(fit));
  if (count <= most) return Math.max(1, count);
  return Math.ceil(count / Math.ceil(count / most));
}
