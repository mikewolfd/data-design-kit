/** The product's name and who makes it. The header, page titles, footer and citations all read it from here. */
export const product = {
  name: 'DDK Data Warehouse',
  maker: { name: 'TealWolf Consulting', site: 'https://tealwolf.consulting' },
};

/** What the front page says first: every table is here, any of them can be used, and they connect. */
export const opening = {
  title: 'Open any table and see how it connects',
  says: 'Every table in the warehouse in one place. See what a row means, filter the rows, ask a question and follow it to related tables, by yourself or with your own AI assistant.',
  headline: 'Open any table and see how it connects',
  lead: 'Every table in the warehouse is here. See what a row means, filter the rows, ask a question, and follow it into the tables it connects to.',
  /** Used in place of `lead` when the publishers are named right below it. */
  leadNamed:
    'Every table from these publishers is here. Filter the rows, ask a question, and follow a table into the ones it connects to.',
  example: 'A table, a subject or a column',
};
/** What the Explore with AI button does, in the words beside it. */
export const aiNote = 'Copies a prompt so your own AI assistant can open these tables too';
