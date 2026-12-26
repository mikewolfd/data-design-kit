/** One kind of thing, such as an agency: how each catalog writes it, what ties the ways together, and what that answers. */
export type Listed = { title: string; href: string };
export type Way = {
  example: string;
  kind: string;
  /** Who writes it this way, and in which datasets. */
  who: { publisher: string; datasets: Listed[] }[];
};
/** What joins one way to the next. Without steps, no catalog states a link and the trail stops. */
export type Between = {
  by: string;
  how: string;
  steps: { says: string; columns: string; measured: string }[];
};
export type Ask = {
  asks: string;
  steps: { who: string; does: string }[];
  care: string;
  /** The catalog that ties the codes together for this question. */
  by?: string;
  open?: { href: string; label: string };
  /** Why it can't be answered yet. */
  waits?: string;
};
export type OneThing = {
  id: string;
  name: string;
  head: string;
  says: string;
  ways: Way[];
  between: Between[];
  care: string;
  asks: Ask[];
};

export const exampleThing: OneThing = {
  id: 'agency',
  name: 'Agency',
  head: 'The river office is written two ways',
  says: 'A list of agencies matches them, so a permit can lead to the office’s testimony.',
  ways: [
    {
      example: 'RIV',
      kind: 'Permit office code',
      who: [
        {
          publisher: 'Example permits',
          datasets: [
            { title: 'Permits', href: 'dataset.html' },
            { title: 'Inspections', href: 'dataset.html' },
          ],
        },
      ],
    },
    {
      example: 'river-office',
      kind: 'Web name',
      who: [
        {
          publisher: 'Example hearings',
          datasets: [{ title: 'Witness organizations', href: 'dataset.html' }],
        },
      ],
    },
    {
      example: 'org:12',
      kind: 'Budget number',
      who: [
        {
          publisher: 'Example budgets',
          datasets: [{ title: 'Spending by office', href: 'dataset.html' }],
        },
      ],
    },
  ],
  between: [
    {
      by: 'Example agency list',
      how: 'Reviewed matches between codes and agencies.',
      steps: [
        {
          says: 'Office codes connects to Offices, by office',
          columns: 'office = office_id',
          measured: 'How many rows match has not been measured.',
        },
      ],
    },
    {
      by: 'Example budgets',
      how: 'No list here matches web names to budget numbers yet.',
      steps: [],
    },
  ],
  care: 'One office can match several witness organizations. Count offices, not rows.',
  asks: [
    {
      asks: 'Which offices issue the most permits, and do they testify?',
      by: 'Example agency list',
      steps: [
        { who: 'Example permits', does: 'counts permits for each office code.' },
        { who: 'Example agency list', does: 'turns each code into a web name.' },
        { who: 'Example hearings', does: 'lists witnesses under that name.' },
      ],
      care: 'An office may have testified under a name that hasn’t been matched.',
      open: { href: 'follow.html', label: 'Follow one example' },
    },
    {
      asks: 'How much does each office spend per permit?',
      steps: [{ who: 'Example budgets', does: 'has spending for each budget number.' }],
      care: 'Budgets cover more than permits.',
      waits: 'No catalog here links budget numbers to office codes yet.',
    },
  ],
};
