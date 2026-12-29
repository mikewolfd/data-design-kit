/** What someone who has never been here needs to know. The page and the guide both read it from here. */

export const startPage = '/how-it-works';

/** Who comes here, and what each of them can do. */
export const people: [who: string, does: string][] = [
  [
    'You have a question',
    'Look up a drug, a bill or your own county. You don’t need to know anything about data or write any code.',
  ],
  [
    'You need a number you can stand behind',
    'See who counted it, what it leaves out and who to credit, before you put it in a story, a class or a meeting.',
  ],
  [
    'You work with data',
    'Download any answer as a spreadsheet, write SQL, or copy code for Python and R.',
  ],
];

export const byHand: [title: string, says: string][] = [
  [
    'Find a table',
    'A table is like a spreadsheet about one subject. Type the subject in everyday words, such as “medicare prescription drugs”, and open a result.',
  ],
  [
    'See what it holds',
    'The first page of a table is called About. It says what one row is, where the facts came from and what to watch out for.',
  ],
  [
    'Look at the rows',
    'Choose Rows. Press a column’s name to sort by it, or “Look up a value” to find a name. You can download what you see and open it in Excel or Google Sheets.',
  ],
];

/**
 * A question and what a good answer to it holds.
 * The figures were read from the table on the public site on December 25, 2026: the rows for all makers of a drug, highest total first.
 */
export const example = {
  question: 'Which drugs did Medicare spend the most on in 2024?',
  table: 'Medicare spending on prescription drugs (Part D)',
  search: 'medicare prescription drugs',
  read: 'December 2026',
  answer:
    'Eliquis, by a wide margin. Medicare’s prescription drug plans recorded about $20.8 billion of spending on it, for 4.4 million people.',
  /** In billions of dollars. */
  amounts: [
    ['Eliquis', 20.8],
    ['Ozempic', 13.0],
    ['Jardiance', 11.4],
    ['Mounjaro', 6.3],
    ['Xarelto', 6.2],
  ] as [name: string, billions: number][],
  limit:
    'These totals are from before drug makers’ rebates, so they aren’t what the drugs cost in the end.',
};

/**
 * One question that takes three tables, each about something different. Shown only on a site that has all three.
 * Read from the public site on December 29, 2026. The member and the district are the 119th Congress's, so the words give its dates.
 */
export const trail = {
  read: 'December 2026',
  asks: 'Who represents ZIP Code 78704 in Congress, and what is the typical household income in that district?',
  /** The same question about the reader's own home. */
  own: 'Who represents my ZIP Code in Congress, and what is the typical household income in that district? My ZIP Code:',
  steps: [
    {
      table: 'spicygov/geo-zip-congressional-districts',
      find: ['zip5', '78704'],
      link: 'The ZIP Code leads to a district',
      finds: '78704 is in Austin, in the 37th District of Texas.',
      source: 'From federal housing and Census Bureau records',
    },
    {
      table: 'spicygov/house-district-members',
      find: ['district_geoid', '4837'],
      link: 'The district leads to its member',
      finds: 'Lloyd Doggett, for the Congress of January 2025 to January 2027.',
      source: 'From a public list of members of Congress',
    },
    {
      table: 'spicygov/census-acs-congressional-district-observations',
      find: ['district_geoid', '4837'],
      link: 'The same district leads to household income',
      finds:
        'The median is about $96,000 a year. Half of households there have more, and half have less.',
      source: 'From Census Bureau surveys, 2020 to 2024',
    },
  ] as {
    table: string;
    find: [column: string, value: string];
    link: string;
    finds: string;
    source: string;
  }[],
};

/** Questions to try. One that ends in a colon is finished by the person who asks it. */
export const tries: [question: string, needs: string][] = [
  [example.question, 'Ready to send'],
  ['Which bills in Congress are about insulin, and what has happened to each?', 'Ready to send'],
  [trail.own, 'Add your ZIP Code'],
  ['What voting equipment did my county use in 2024? My county and state:', 'Add your county'],
];

/** What to do once one table isn't enough. */
export const further =
  'One table may not be enough. Its Connections page shows which others mention the same thing, such as the same bill or county, so you can go from one to the next.';

/** Who is behind the site, and what they did. */
export const maker = (name: string) =>
  `This isn’t a government website. ${name} built it to put public data from different publishers in one place and show how it connects.`;

export const withAi: [title: string, says: string][] = [
  [
    'Press “Explore with AI”',
    'It is at the top of every page. It copies a long message, called a prompt, that tells an assistant where these tables are and how to read them. Some of it is code. That part is for the assistant, so you don’t have to read it.',
  ],
  [
    'Open your assistant and paste',
    'Click in the box where you would type. On a computer, press Ctrl and V, or ⌘ and V on a Mac. On a phone, hold your finger on the box and choose Paste.',
  ],
  [
    'Type your question at the end, and send it',
    'Write it the way you would ask a person. Say where you live, which year you mean and what you want it for, if that matters.',
  ],
  [
    'Check the answer',
    'An assistant can be wrong and still sound sure. Ask which table it used, then open the link it gives you and look for the same number.',
  ],
];

/** What to type next, once there is an answer. */
export const next = [
  'Say that in simpler words.',
  'Which table is that from? Give me the link.',
  'What does this number leave out?',
  'What else could I ask about this?',
];

/** Adding the site's own address to an assistant, from each maker's help pages in December 2026. */
export const connecting: [assistant: string, does: string][] = [
  [
    'Claude',
    'Works on the free plan, which allows one. On the website, choose Customize, then Connectors, then “Add custom connector”. Paste the address and press Add.',
  ],
  [
    'Gemini',
    'For adults in the US, in English, with a personal Google account and History turned on. On the website, open Settings, then Connected Apps, then “Add a custom app”. Paste the address.',
  ],
  [
    'ChatGPT',
    'Needs a Pro, Business, Enterprise or Edu plan. On the website, open Plugins, press the plus button, then “Add custom MCP server”. Give it a name and paste the address.',
  ],
];

export const troubles: [problem: string, does: string][] = [
  [
    'It says it can’t open the site',
    'This is common, even with well-known assistants. Reply: “Give me an address to open.” Open it, copy what the page says and paste it into the chat. It can take two or three rounds.',
  ],
  [
    'It asks you to sign in',
    'Some won’t start, or won’t take a long page, until you do. Use your own account, or paste only the first part of the page. This site never asks you to sign in.',
  ],
  [
    'It answers without naming a table',
    'It may be answering from memory. Reply: “Use the tables at the address I gave you, and name the one you used.”',
  ],
  [
    'It says the data can’t answer',
    'That is a good sign, because it isn’t guessing. Ask what the tables do have on the subject.',
  ],
  [
    'You would have to share something private',
    'Leave it out. What you type goes to the company that runs your assistant, not to this site.',
  ],
];
