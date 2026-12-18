/**
 * Tells a loader whether its answer is still wanted: a slow answer that comes after a newer run started must not
 * replace that run's. Each call begins a run and gives a function that is true until the next call:
 *
 *   const begin = latest();
 *   const load = async () => {
 *     const current = begin();
 *     const rows = await query();
 *     if (current()) list.set(rows);
 *   };
 */
export function latest(): () => () => boolean {
  let run = 0;
  return () => {
    const mine = ++run;
    return () => mine === run;
  };
}
