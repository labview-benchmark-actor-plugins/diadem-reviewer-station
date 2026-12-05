/** Correlate time-sorted frame and trace rows by their integer nanosecond instants. */
export function correlate(frames, dettEvents, visaCalls, markers) {
  const written = [];
  const intervals = [];
  for (let i = 0; i < frames.length; i += 1) {
    const frame = frames[i];
    if (!frame.written) continue;
    if (Number.isFinite(frame.intervalS)) intervals.push(frame.intervalS);
    if (written.length && written[written.length - 1].timeNs === frame.timeNs) written[written.length - 1].row = i + 1;
    else written.push({ timeNs: frame.timeNs, row: i + 1 });
  }
  intervals.sort((a, b) => a - b);
  const middle = Math.floor(intervals.length / 2);
  const writtenCount = frames.reduce((count, frame) => count + (frame.written ? 1 : 0), 0);
  const interval_median_s = writtenCount < 2 || !intervals.length ? Number.NaN
    : intervals.length % 2 ? intervals[middle] : intervals[middle - 1] / 2 + intervals[middle] / 2;

  const lowerBound = (rows, instant, key) => {
    let lo = 0;
    let hi = rows.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (key(rows[mid]) < instant) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const result = {
    ShownRow: [], PrevWrittenRow: [], NextWrittenRow: [], Gap: [],
    DettCount: [], VisaCount: [], MarkerCount: [],
    FirstDettRow: [], FirstVisaRow: [], FirstMarkerRow: [],
    interval_median_s,
  };
  for (let i = 0; i < frames.length; i += 1) {
    const frame = frames[i];
    const at = lowerBound(written, frame.timeNs, (row) => row.timeNs);
    const tied = at < written.length && written[at].timeNs === frame.timeNs;
    const shown = tied ? at : at - 1;
    const next = tied ? at + 1 : at;
    result.ShownRow.push(shown >= 0 ? written[shown].row : 0);
    result.PrevWrittenRow.push(shown > 0 ? written[shown - 1].row : 0);
    result.NextWrittenRow.push(next < written.length ? written[next].row : 0);
    result.Gap.push(!frame.written || frame.intervalS > 2 * interval_median_s ? 1 : 0);
    for (const [rows, countName, firstName] of [
      [dettEvents, 'DettCount', 'FirstDettRow'],
      [visaCalls, 'VisaCount', 'FirstVisaRow'],
      [markers, 'MarkerCount', 'FirstMarkerRow'],
    ]) {
      let first = 0;
      let count = frame.written ? 0 : -1;
      if (frame.written && tied && written[at].row === i + 1) {
        const start = lowerBound(rows, frame.timeNs, (row) => row);
        const end = next < written.length ? lowerBound(rows, written[next].timeNs, (row) => row) : rows.length;
        count = end - start;
        if (count) first = start + 1;
      }
      result[countName].push(count);
      result[firstName].push(first);
    }
  }
  return result;
}
