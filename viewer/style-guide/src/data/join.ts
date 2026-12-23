/** What a publisher does to be included. The page, the front page and the guide all read it from here. */
import example from '../../../../examples/quickstart/permits.json?raw';

const repository = 'https://github.com/mikewolfd/data-design-kit';

export const join = {
  page: '/add-data',
  /** Opens the form in `.github/ISSUE_TEMPLATE/add-data.yml`. It needs a GitHub account. */
  request: `${repository}/issues/new?template=add-data.yml`,
  guide: `${repository}/blob/main/examples/quickstart/README.md`,
};

export type JoinStep = {
  title: string;
  says: string;
  code?: { text: string; label: string; copy: string };
  /** What to change in the code, by the name it has there. */
  change?: [name: string, says: string][];
  after?: string;
};

export const joinSteps: JoinStep[] = [
  {
    title: 'Install DDK',
    says: 'It runs on your computer. Installing it sends nothing about your data.',
    code: {
      text: `pip install "data-design-kit[rdf] @ git+${repository}"`,
      label: 'Install command',
      copy: 'Copy the command',
    },
  },
  {
    title: 'Describe your file',
    says: 'Use your file’s address here. DDK reads its column names and types and writes permits.json. It copies no rows.',
    code: {
      text: 'ddk describe https://data.example.org/permits.parquet --output permits.json',
      label: 'Command that describes a file',
      copy: 'Copy the command',
    },
    after:
      'It also says whether visitors’ browsers can read your file from this site. They need that to run questions on it. If your server refuses, people can still find your data and open its rows. The command says which setting to change.',
  },
  {
    title: 'Add what only you know',
    says: 'Open permits.json and replace each text that starts with FILL IN. This is a finished example. The city in it is made up.',
    code: { text: example.trim(), label: 'Finished example', copy: 'Copy the example' },
    change: [
      ['businessName', 'The name people will see'],
      ['description', 'What it covers, and what it leaves out'],
      ['dataGranularityDescription', 'What one row is'],
      ['public_base_url', 'A folder on your site for the finished description. It can be new'],
    ],
  },
  {
    title: 'Check it',
    says: 'DDK compares your description with the file at its public address. It prints “DDK passed”, or says what doesn’t match.',
    code: {
      text: 'ddk publish-external permits.json --output catalog --format human',
      label: 'Check command',
      copy: 'Copy the command',
    },
  },
  {
    title: 'Put the description on your site',
    says: 'Run this on your web server. Replace /var/www/html/ddk with the folder your site serves at public_base_url.',
    code: {
      text: 'ddk publish-external permits.json --output catalog --format human \\\n  --storage-root /var/www/html/ddk --publish',
      label: 'Publish command',
      copy: 'Copy the command',
    },
    after:
      'Your catalog now has an address: public_base_url followed by /current.json. Can’t run commands on your server? Skip this step and paste permits.json into your request.',
  },
];

export const joinFacts: [title: string, says: string][] = [
  [
    'Your file stays put',
    'This site reads rows from your address when someone opens them. If you replace the file and keep the same columns, you don’t need to do anything here.',
  ],
  [
    'A person reads each request',
    'Nothing is added automatically. The request is public, so you can see what was asked and answered.',
  ],
  [
    'Links are stated, not guessed',
    'Tell us which column holds a shared ID, such as a bill number or a county code. A link is added only after real rows match.',
  ],
  [
    'Share only public data',
    'Anyone who can open this site will be able to read the rows, and so can any AI assistant connected to it.',
  ],
];
