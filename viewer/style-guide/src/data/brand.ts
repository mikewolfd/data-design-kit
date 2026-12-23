/** The product's name and who makes it. The header, page titles, footer and citations all read it from here. */
export const product = {
  name: 'DDK Data Warehouse',
  maker: { name: 'TealWolf Consulting', site: 'https://tealwolf.consulting' },
};

/** What the front page says first: what a visitor gets, not how the site is built. A site under another name gets the plainer one. */
export const opening = {
  title: 'See where a name turns up in government records',
  says: 'Search a company, a person or a subject across hearings, bills, court opinions, grants and lobbying filings at once, then open the rows and check them. Works with your own AI assistant.',
  headline: 'See where a name turns up in government records',
  lead: 'One search looks inside hearings, bills, court opinions, grants and lobbying filings. Open the rows and check them yourself.',
  example: 'A company, a person or a subject',
  /** Each found rows in several datasets on the live site on December 23, 2026. */
  tries: ['Pfizer', 'insulin', 'PFAS'],
};
export const plainOpening: typeof opening = {
  title: 'Find public data and check it yourself',
  says: 'Search public data in one place, then open the rows and check them. Works with your own AI assistant.',
  headline: 'Find public data and check it yourself',
  lead: 'Search by subject, place or column. See the rows, where they came from and what they leave out.',
  example: 'A subject, a place or a column',
  tries: [],
};
/** What the Explore with AI button does, in the words beside it. */
export const aiNote = 'Copies a prompt that sends your own AI assistant to these records';
