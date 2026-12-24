/** The U.S. states and areas a reader can name, and how a column writes them. */
export type State = { name: string; abbr: string; fips: string };
/** A column of U.S. states. `holds` is there when the publisher says how it writes them: two letters ("NM") or the two-digit Census code ("35"). */
export type StateColumn = { column: string; holds?: 'abbr' | 'fips' };

export const states: State[] =
  `AL 01 Alabama|AK 02 Alaska|AZ 04 Arizona|AR 05 Arkansas|CA 06 California|CO 08 Colorado|CT 09 Connecticut|DE 10 Delaware|DC 11 District of Columbia|FL 12 Florida|GA 13 Georgia|HI 15 Hawaii|ID 16 Idaho|IL 17 Illinois|IN 18 Indiana|IA 19 Iowa|KS 20 Kansas|KY 21 Kentucky|LA 22 Louisiana|ME 23 Maine|MD 24 Maryland|MA 25 Massachusetts|MI 26 Michigan|MN 27 Minnesota|MS 28 Mississippi|MO 29 Missouri|MT 30 Montana|NE 31 Nebraska|NV 32 Nevada|NH 33 New Hampshire|NJ 34 New Jersey|NM 35 New Mexico|NY 36 New York|NC 37 North Carolina|ND 38 North Dakota|OH 39 Ohio|OK 40 Oklahoma|OR 41 Oregon|PA 42 Pennsylvania|RI 44 Rhode Island|SC 45 South Carolina|SD 46 South Dakota|TN 47 Tennessee|TX 48 Texas|UT 49 Utah|VT 50 Vermont|VA 51 Virginia|WA 53 Washington|WV 54 West Virginia|WI 55 Wisconsin|WY 56 Wyoming|AS 60 American Samoa|GU 66 Guam|MP 69 Northern Mariana Islands|PR 72 Puerto Rico|VI 78 Virgin Islands`
    .split('|')
    .map((line) => ({ abbr: line.slice(0, 2), fips: line.slice(3, 5), name: line.slice(6) }));

const spoken = new Map([
  ...states.map((state) => [state.name.toLowerCase(), state] as const),
  ...['washington dc', 'washington d c'].map(
    (name) => [name, states.find(({ abbr }) => abbr === 'DC')!] as const,
  ),
]);
/* The longest name first, so that "West Virginia" is never Virginia and "Washington, D.C." is never the state. */
const anyState = new RegExp(
  `\\b(?:${[...spoken.keys()].sort((a, b) => b.length - a.length).join('|')})\\b`,
  'g',
);
const flat = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

/** The states a text names in full. Two letters are never read as a state, because "in", "or" and "me" are words. */
export const statesIn = (text: string): State[] => [
  ...new Set((flat(text).match(anyState) ?? []).map((name) => spoken.get(name)!)),
];
/** The text with every state name taken out. */
export const withoutStates = (text: string): string =>
  flat(text).replace(anyState, ' ').replace(/\s+/g, ' ').trim();
/** What to look for in a column to find one state's rows. Nothing where nobody said how the column writes a state. */
export const stateValue = (state: State, { holds }: StateColumn): string | undefined =>
  holds && state[holds];

/** The columns that hold a state because a city, ZIP code, county or district of the same address sits beside them. A "state" alone is often how far a step got. */
export function addressStates(columns: string[]): StateColumn[] {
  const names = new Set(columns.map((name) => name.toLowerCase()));
  return columns.flatMap((column) => {
    const start = /^(.*_)?state$/i.exec(column) && column.slice(0, -5).toLowerCase();
    return typeof start === 'string' &&
      ['city', 'zip', 'zip5', 'zip_code', 'postal_code', 'county', 'district'].some((part) =>
        names.has(start + part),
      )
      ? [{ column }]
      : [];
  });
}
