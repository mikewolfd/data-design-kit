/** The product's name and who makes it. The header, page titles, footer and citations all read it from here. */
export const product = {
  name: 'DDK Data Warehouse',
  maker: { name: 'TealWolf Consulting', site: 'https://tealwolf.consulting' },
};

/** What the front page says first: what a visitor can do, and how to find a table. */
export const opening = {
  title: 'Open public data and see how it connects',
  says: 'Public data in one place, table by table. See what a row means, filter the rows, ask a question and follow a row to related tables, by yourself or with your own AI assistant.',
  headline: 'Open public data and see how it connects',
  lead: 'Public tables from connected publishers, in one place. Search them yourself, or ask your own AI assistant.',
  example: 'Table, subject or column',
};
const either = new Intl.ListFormat('en-GB', { type: 'disjunction' });
/** Why the connections matter, said beside the picture of them. The names are things that several tables here share. */
export const connecting = {
  title: 'How the data connects',
  says: (names: string[]) =>
    `Different tables often mention the same thing${names.length ? `, such as ${either.format(names.map((name) => `${/^[aeiou]/i.test(name) ? 'an' : 'a'} ${name}`))}` : ''}. That is what links them. Start with one table and follow a link to the next. Together, they can answer questions that no single table can.`,
  ai: 'An AI assistant that can open this site can use the same links. It can find the right tables, answer from their real rows and link you to the data behind each answer, so you can check it yourself. If yours can’t, ask it for an address to open, and paste what that page says into the chat.',
};
/** What the Explore with AI button does, in the words beside it. */
export const aiNote = 'Copies a message, called a prompt, to paste into your own AI assistant';
