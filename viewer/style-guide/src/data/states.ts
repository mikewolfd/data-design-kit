/** How a look can end. A solid line finished, dots did not, so an answer and a failure never look alike. */
export type Ending = 'busy' | 'found' | 'none' | 'part' | 'stopped' | 'cant';
export type State = {
  where: string;
  ending: Ending;
  says: string;
  more?: string;
  /** What people can do next, in the words of the button or link. */
  offers?: string;
};

export const endings: {
  ending: Ending;
  name: string;
  means: string;
  rule: string;
}[] = [
  {
    ending: 'busy',
    name: 'Still looking',
    means: 'Work has begun. Nothing is known yet.',
    rule: 'Say what is being opened. Keep anything already on the page. Never write “nothing” yet.',
  },
  {
    ending: 'found',
    name: 'Here it is',
    means: 'Everything asked for was read.',
    rule: 'Say how much was read, then show it.',
  },
  {
    ending: 'none',
    name: 'Nothing there',
    means: 'We looked everywhere we said we would, and there is none.',
    rule: 'Say where we looked. Offer a way to change the question. Never offer to try again.',
  },
  {
    ending: 'part',
    name: 'Partly here',
    means: 'Some of it arrived, and some did not.',
    rule: 'Keep what arrived. Name what is absent. Add “so far” to any count.',
  },
  {
    ending: 'stopped',
    name: 'Couldn’t finish',
    means: 'Something did not answer. There may be a match.',
    rule: 'Say it may still be there. Offer to try again.',
  },
  {
    ending: 'cant',
    name: 'Can’t be done here',
    means: 'Trying again would change nothing.',
    rule: 'Say why in one line. Offer another way to the same thing.',
  },
];

export const groups: { screen: string; href: string; states: State[] }[] = [
  {
    screen: 'Home',
    href: 'home.html',
    states: [
      {
        where: 'One publisher is silent',
        ending: 'part',
        says: 'Congressional Tech did not answer just now',
        more: 'Its data is missing from this page.',
        offers: 'Try again',
      },
      {
        where: 'The list of catalogs fails',
        ending: 'stopped',
        says: 'We couldn’t open the list of catalogs',
        more: 'This page can’t show what is here until it opens.',
        offers: 'Try again',
      },
      {
        where: 'No dataset is fit to lead',
        ending: 'cant',
        says: 'The page opens on its questions, with no picture',
        more: 'Never draw a list of codes just because its rows are easy to open.',
      },
      {
        where: 'A brand-new site',
        ending: 'none',
        says: 'No catalog is connected to this site yet',
        offers: 'How to connect one',
      },
    ],
  },
  {
    screen: 'Search',
    href: 'search.html',
    states: [
      {
        where: 'The list of catalogs did not open',
        ending: 'stopped',
        says: 'We couldn’t start the search',
        more: 'The list of catalogs did not open. Nothing was searched.',
        offers: 'Try again',
      },
      { where: 'While searching', ending: 'busy', says: 'Looking for “bridge inspection bills”' },
      {
        where: 'Everyone answered',
        ending: 'none',
        says: 'No dataset matches “bridge inspection bills”',
        more: 'We checked the title, stored name, description and column names of all 246 datasets.',
        offers: 'Use fewer words',
      },
      {
        where: 'Someone is silent',
        ending: 'part',
        says: '12 datasets so far',
        more: 'Spicy Regs did not answer, so its datasets weren’t checked.',
        offers: 'Try Spicy Regs again',
      },
      {
        where: 'Someone is silent, no matches yet',
        ending: 'stopped',
        says: 'We couldn’t finish looking',
        more: 'What you want may be with Spicy Regs, which did not answer.',
        offers: 'Try Spicy Regs again',
      },
      {
        where: 'Only rows mention it',
        ending: 'found',
        says: 'No dataset is about “H.R. 11270”, but rows mention it',
        offers: 'Open those rows',
      },
      {
        where: 'Rows can’t be searched',
        ending: 'cant',
        says: '22 datasets don’t let this site search their rows',
        more: 'They are named, so you can look in them yourself.',
        offers: 'See which',
      },
      {
        where: 'Only supporting data matches',
        ending: 'found',
        says: '1 dataset for “recording matches”',
        more: 'It shows how other data was collected or matched. With nothing else to show, it is not tucked away.',
      },
    ],
  },
  {
    screen: 'Dataset',
    href: 'dataset.html',
    states: [
      {
        where: 'The rows are on their way',
        ending: 'busy',
        says: 'Opening the rows',
        more: 'The title, columns and links are already readable.',
      },
      {
        where: 'The rows fail',
        ending: 'stopped',
        says: 'The rows didn’t open',
        more: 'The data may still be fine. This site could not read it just now.',
        offers: 'Try again',
      },
      {
        where: 'The file has no rows',
        ending: 'none',
        says: 'This table opened and has no rows in it',
        more: 'Leave out the line about filtering, because there is nothing to filter.',
      },
      {
        where: 'The file won’t open',
        ending: 'cant',
        says: 'The catalog says this version can no longer be opened',
        offers: 'See the newest version',
      },
      {
        where: 'No copy to open',
        ending: 'cant',
        says: 'This catalog describes the data but lists no copy of it to open',
        offers: 'See its columns, or the original',
      },
      {
        where: 'The rows are private',
        ending: 'cant',
        says: 'The publisher keeps the location of these rows private',
        offers: 'Ask the publisher',
      },
      {
        where: 'The version was withdrawn',
        ending: 'cant',
        says: 'The version in your link is not listed here',
        more: 'It may have been withdrawn.',
        offers: 'See the version this catalog offers',
      },
      {
        where: 'The catalog moved on',
        ending: 'found',
        says: 'The catalog has changed since this link was made',
        more: 'You are seeing the newest copy, so details may differ from what the sender saw.',
      },
      {
        where: 'Nobody says who made the values',
        ending: 'cant',
        says: 'The publisher hasn’t said who made these values',
        offers: 'Ask the publisher',
      },
      {
        where: 'Who made them is half said',
        ending: 'part',
        says: 'Worked out from other data. How isn’t stated',
        more: 'Older catalogs could not say more.',
      },
      {
        where: 'A word this site doesn’t know',
        ending: 'cant',
        says: 'The publisher describes who made these values with a word this site doesn’t know: “aggregation”',
        more: 'Never swap it for a word we do know.',
      },
      {
        where: 'It is no longer kept up',
        ending: 'found',
        says: 'The publisher marks this dataset “deprecated”',
        more: 'The rows still open. Any status but “active” is shown, in the publisher’s word.',
        offers: 'Search for a newer one',
      },
      {
        where: 'The copy can change',
        ending: 'found',
        says: 'These rows can change without a new version',
        more: 'They are read from the publisher each time. Write down the date you used them.',
      },
      {
        where: 'Only a sample',
        ending: 'part',
        says: 'The catalog calls this a sample',
        more: 'Don’t treat its totals as the whole, or a missing row as proof of nothing.',
      },
      {
        where: 'Only a set period',
        ending: 'part',
        says: 'This covers part of the record: 2015 to 2026',
        more: 'Give the period the publisher states. Without one, say it isn’t stated.',
      },
      {
        where: 'No rows yet',
        ending: 'none',
        says: 'The catalog says this dataset has no rows yet',
      },
    ],
  },
  {
    screen: 'Rows',
    href: 'table.html',
    states: [
      {
        where: 'More rows on the way',
        ending: 'busy',
        says: 'Opening more rows',
        more: 'The ones above stay where they are.',
      },
      { where: 'An empty table', ending: 'none', says: 'This table opened and has no rows in it' },
      {
        where: 'Filters leave nothing',
        ending: 'part',
        says: 'None of the newest 132 match',
        more: 'The other 30,606 rows have not been looked at.',
        offers: 'Clear filters',
      },
      {
        where: 'Nothing came, and nobody says why',
        ending: 'stopped',
        says: 'No rows came back',
        more: 'The source did not say whether there are any.',
        offers: 'Try again',
      },
      {
        where: 'A value isn’t there',
        ending: 'none',
        says: 'No row in the whole table has “S. 4785” as its bill',
        offers: 'Show every row',
      },
      {
        where: 'A lookup gives up',
        ending: 'stopped',
        says: 'We couldn’t finish looking for “S. 4785”',
        more: 'It may still be there.',
        offers: 'Try again',
      },
      {
        where: 'No lookup here',
        ending: 'cant',
        says: 'This catalog can’t look up one value across the whole table',
        offers: 'Filter the rows that are open',
      },
      {
        where: 'A lookup is turned down',
        ending: 'cant',
        says: 'This catalog can’t look that up',
        more: 'No rows were looked at, so “rare” may still be there.',
        offers: 'Go back to the first rows',
      },
      {
        where: 'A link whose value doesn’t fit',
        ending: 'cant',
        says: '“many” can’t be a number of yes votes',
        more: 'It came with your link. The rows below are not filtered by it.',
        offers: 'Type a whole number',
      },
      {
        where: 'Next rows fail',
        ending: 'part',
        says: 'The next rows didn’t open',
        more: 'The ones above are still good.',
        offers: 'Try again',
      },
      {
        where: 'Too large',
        ending: 'cant',
        says: 'These rows are too large to show here',
        offers: 'Download the file',
      },
      {
        where: 'The end isn’t stated',
        ending: 'part',
        says: 'No match so far',
        more: 'The source did not say whether there are more rows.',
        offers: 'Open more rows',
      },
    ],
  },
  {
    screen: 'Ask',
    href: 'ask.html',
    states: [
      {
        where: 'Working',
        ending: 'busy',
        says: 'Working it out',
        more: 'The question stays readable, and can still be changed.',
      },
      {
        where: 'A new answer arrives',
        ending: 'found',
        says: '9 senators, all Republicans',
        more: 'After “Run it”, the page moves to these words and a screen reader reads them.',
      },
      {
        where: 'A table won’t join in',
        ending: 'part',
        says: 'Congressional bills didn’t open',
        more: 'The SQL can’t use it yet. The other tables still work.',
        offers: 'Try again',
      },
      {
        where: 'An empty answer',
        ending: 'none',
        says: 'No senator did',
        more: 'Every question has its own words for this.',
      },
      {
        where: 'The answer never came',
        ending: 'stopped',
        says: 'We couldn’t finish working this out',
        more: 'There may still be an answer. This site did not get one.',
        offers: 'Try again',
      },
      {
        where: 'The SQL has a mistake',
        ending: 'cant',
        says: 'That SQL did not run',
        more: 'The database’s own message sits below it, and your SQL stays as you wrote it.',
        offers: 'Change it, or put it back',
      },
      {
        where: 'The SQL was edited',
        ending: 'part',
        says: 'You have changed the SQL since this answer',
        offers: 'Run it',
      },
      {
        where: 'An old link',
        ending: 'cant',
        says: 'The question in your link is no longer here',
        more: 'This is another one.',
        offers: 'See all questions',
      },
      {
        where: 'No questions',
        ending: 'none',
        says: 'This publisher has no questions for this dataset yet',
        offers: 'Browse the rows',
      },
    ],
  },
  {
    screen: 'Follow',
    href: 'follow.html',
    states: [
      {
        where: 'Finding what is next',
        ending: 'busy',
        says: 'Looking for datasets this row leads to',
      },
      {
        where: 'A list is empty',
        ending: 'none',
        says: 'Congressional bills was searched and has no matching row',
      },
      {
        where: 'A list fails',
        ending: 'stopped',
        says: 'We couldn’t finish looking in Congressional bills',
        more: 'A match may still be there.',
        offers: 'Try again',
      },
      {
        where: 'The trail ends',
        ending: 'none',
        says: 'No stated link leads on from this row',
        more: 'That doesn’t mean nothing else mentions it.',
      },
      {
        where: 'The row is gone',
        ending: 'none',
        says: 'No row matches this link',
        more: 'It may have been removed since the link was made.',
        offers: 'Browse the rows',
      },
      {
        where: 'Two rows fit',
        ending: 'found',
        says: 'More than one row fits this link',
        more: 'The publisher states no key for them. This is the first.',
      },
    ],
  },
  {
    screen: 'Connections',
    href: 'connections.html',
    states: [
      {
        where: 'No links',
        ending: 'none',
        says: 'No publisher here has linked this data to any other',
        more: 'There may be links the publishers haven’t listed.',
      },
      {
        where: 'No way across',
        ending: 'none',
        says: 'No publisher has stated a way between these two',
      },
      {
        where: 'Someone is silent',
        ending: 'part',
        says: 'Congressional Tech did not answer, so some links may be missing',
        offers: 'Try again',
      },
    ],
  },
  {
    screen: 'Changes',
    href: 'changes.html',
    states: [
      {
        where: 'Same columns',
        ending: 'none',
        says: 'The columns are the same, but rows may differ',
      },
      {
        where: 'Nothing to compare',
        ending: 'cant',
        says: 'The two can’t be compared here',
        more: 'At least one of them lists no columns.',
        offers: 'Choose another version',
      },
      {
        where: 'Only facts differ',
        ending: 'part',
        says: 'What the publisher recorded about each version',
        more: 'The catalog lists the same columns for every version, so whether they changed is not known.',
      },
    ],
  },
  {
    screen: 'Sources',
    href: 'sources.html',
    states: [
      {
        where: 'No check reports',
        ending: 'cant',
        says: 'The publisher has not released any check reports',
        more: 'That is not a sign of a problem.',
        offers: 'Compare with the original',
      },
      {
        where: 'Only the group’s sources are listed',
        ending: 'part',
        says: 'Which sources this dataset used isn’t stated',
        more: 'The publisher lists them for a group of datasets. Any of them may not have been used for this one.',
      },
      {
        where: 'A build used only some inputs',
        ending: 'part',
        says: 'The last build read only some of its inputs',
        more: 'The dataset may be missing rows that it normally has.',
      },
      {
        where: 'No recorded gaps',
        ending: 'cant',
        says: 'The catalog records no gaps for this data',
        more: 'That is not proof that nothing is missing.',
      },
      {
        where: 'A record fails',
        ending: 'stopped',
        says: 'The record didn’t open',
        offers: 'Try again',
      },
      {
        where: 'No terms',
        ending: 'cant',
        says: 'The catalog states no terms of use',
        offers: 'Check with the publisher before you republish it',
      },
    ],
  },
  {
    screen: 'Any page',
    href: 'search.html',
    states: [
      {
        where: 'A link with no dataset',
        ending: 'cant',
        says: 'This link doesn’t say which dataset',
        offers: 'Search for the data you want',
      },
      {
        where: 'A catalog that isn’t here',
        ending: 'cant',
        says: 'This site has no catalog by that name',
        more: 'The link may be old, or the catalog may have moved.',
        offers: 'Search everything that is here',
      },
      {
        where: 'A renamed dataset',
        ending: 'cant',
        says: 'This catalog has no dataset by that name',
        more: 'Spicy Regs may have renamed or removed it.',
        offers: 'Search for the data you want',
      },
      {
        where: 'The catalog fails',
        ending: 'stopped',
        says: 'We couldn’t open this catalog',
        more: 'This tells you nothing about the data itself, so try again before you draw a conclusion.',
        offers: 'Try again',
      },
    ],
  },
];
