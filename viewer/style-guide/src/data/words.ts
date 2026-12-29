/** Turn publisher wording and column names into words a newcomer can read. Exact names stay available. */

const buildNotes = [
  'native output definition',
  'retained source interpretation',
  'retained selected layout',
  'retained previous layout',
  'historical field meanings',
];

export function splitTitle(title: string): { title: string; titleNote?: string } {
  const at = title.lastIndexOf(' — ');
  const note = at > 0 ? title.slice(at + 3) : '';
  return buildNotes.includes(note) ? { title: title.slice(0, at), titleNote: note } : { title };
}

const acronyms = new Set(['eia', 'epa', 'pudl', 'ferc', 'dic', 'iso', 'nox', 'so2', 'co2', 'us', 'id', 'json', 'url', 'fec', 'cbo', 'crs', 'gao', 'uei', 'rin', 'cfr', 'usc', 'ein', 'pdf', 'fcc', 'sam', 'irs', 'fips', 'npi', 'cik', 'ccn', 'eavs', 'ocd', 'usps', 'usda', 'cvap', 'vra']);

export function columnWords(name: string): string {
  const words = name
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/(eia|ferc)(\d)/gi, '$1 $2')
    .split(/[_\s.-]+/)
    .filter(Boolean)
    .map((word) => (acronyms.has(word.toLowerCase()) ? word.toUpperCase() : word.toLowerCase()));
  const text = words.join(' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Words from a column name in the middle of a sentence. Only a plain first word loses its capital, so "UEI" keeps its own. */
export const lower = (text: string) => (/^[A-Z][a-z]/.test(text) ? text.charAt(0).toLowerCase() + text.slice(1) : text);

const kinds: Record<string, string> = {
  string: 'Text', integer: 'Whole number', number: 'Number', boolean: 'Yes or no',
  date: 'Date', timestamp: 'Date and time', array: 'List', object: 'Group of values',
};
export const typeWords = (type: string) => kinds[type] ?? 'Not stated';

/** A table name standing in for a title, such as core_eia__entity_plants. */
export const looksLikeName = (title: string) => !/\s/.test(title) && /[_\d]|^[a-z]+$/.test(title);

/** The first sentence, so a long technical note never lands on the first screen. The points in "U.S." don't end one. */
export function firstSentence(text: string): string {
  const line = (text.trim().split(/\n\s*\n/)[0] ?? '').replaceAll('`', '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/\s+/g, ' ').trim();
  if (/^\w+:/.test(line) && !/^One /.test(line)) return '';
  const match = /^.*?(?<!\b[A-Z])[.!?](?=\s+[A-Z(]|$)/.exec(line);
  return match ? match[0] : line;
}

export const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** What two datasets share when they join, said the way a reader would. */
const shared: Record<string, string> = {
  bill_id: 'bill', system_code: 'committee', bioguide_id: 'member of Congress', docket_id: 'docket', agency_code: 'agency',
  scorecard_id: 'scorecard', filing_uuid: 'lobbying filing', rin: 'planned rule', cluster_id: 'court decision',
  committee_id: 'political committee', candidate_id: 'candidate', vote_id: 'vote', event_id: 'meeting',
  registrant_id: 'lobbying firm', client_id: 'lobbying client', proceeding_id: 'proceeding', document_id: 'document',
  document_number: 'Federal Register document', opinion_id: 'court opinion', cl_docket_id: 'court case', comment_id: 'comment',
  amendment_id: 'amendment', law_id: 'law', table3_key: 'law', uei: 'registered organization', report_id: 'report', package_id: 'published package',
  publication_id: 'publication', nomination_id: 'nomination', record_id: 'record', video_key: 'video', list_row: 'document',
  plant_id_eia: 'power plant', generator_id: 'generator', boiler_id: 'boiler', utility_id_eia: 'utility', plant_id_pudl: 'power plant', utility_id_pudl: 'utility', plant_name_ferc1: 'power plant',
  link_key: 'document link', witness_key: 'witness', agenda_item_id: 'agenda item', handle: 'video channel', publisher_id: 'scorecard publisher',
  source_identifier: 'ID number of a person or organization', roll_number: 'vote', generic_name: 'drug', hcpcs_code: 'billing code',
  npi: 'health care provider', cik: 'SEC filer', ccn: 'hospital', nid: 'judge', form_id_number: 'IRS form from a political organization',
};
/** Columns often name a code. A reader knows the thing, not its code or the year of its list. */
const plainly: [string, RegExp][] = [
  ['state', /(^|\b)state( (code|abbr|abbreviation|fips))+$/],
  ['county', /(^|\b)county (geoid|fips)( (code|\d{4}))*$/],
  ['congressional district', /^(cd|(congressional )?district) geoid( \d{3})?$/],
  ['employer ID number (EIN)', /(^|\b)ein$/],
  ['organization', /^org( id)?$/],
];
export function sharedThing(columns: string[], list = ''): string {
  const key = columns.map((name) => name.split('.')[0] ?? name);
  if (key.length > 1 && key.includes('report_date')) return `${sharedThing(key.filter((name) => name !== 'report_date'), list)} and report date`;
  /* A drug's price in one year is matched by drug and year, so naming only the year would mislead. */
  const year = /(^|_)year$/i;
  if (key.length > 1 && key.some((name) => year.test(name)) && !key.every((name) => year.test(name))) return `${sharedThing(key.filter((name) => !year.test(name)), list)} and year`;
  if (key.some((name) => /state$/i.test(name)) && key.some((name) => /district$/i.test(name))) return 'congressional district';
  if (key.join() === 'filing_id,ein') return 'filing';
  /* These names mean nothing outside the catalog, and the list they belong to says what they number. */
  if (key.join() === 'resource_iri' && /agenc/i.test(list)) return 'agency';
  if (key.join() === 'resource' && /subject term/i.test(list)) return 'subject term';
  /* A column called only "code" says nothing, so the list it belongs to names it. */
  if (key.join() === 'code') return /codes (.+?)s?$/.exec(list)?.[1] ?? 'code';
  if (key.includes('member_key') && key.includes('vote_id')) return 'member and vote';
  if (key.includes('metric_id')) return 'scorecard measure';
  if (key.includes('item_id')) return 'scorecard item';
  if (key.includes('methodology_id')) return 'scorecard method';
  if (key.includes('publisher_member_key')) return 'member on the scorecard';
  if (key.includes('cfr_part') || key.includes('part')) return 'regulation part';
  if (key.includes('activity_index')) return 'lobbying activity';
  if (key.includes('usc_section_key')) return 'section of law';
  if (key.includes('term_index')) return 'term in office';
  for (const name of [...key].reverse()) if (shared[name]) return shared[name];
  const said = lower(columnWords(key.at(-1) ?? 'value'));
  return plainly.find(([, code]) => code.test(said.toLowerCase()))?.[0] ?? said;
}
