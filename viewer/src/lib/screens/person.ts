/** Whether a search may be for a person. The rows of the tables of people then say whether anyone has that name. */
import { withoutAccents } from '../../domain/order';

/** Titles that only go before a name. */
const titles = /^(sen|senator|rep|congressman|congresswoman|mr|mrs|ms|dr)\.?$/i;
/** Titles that are everyday words too, as in "judge salaries". */
const everydayTitles =
  /^(representative|judge|justice|secretary|president|gov|governor|speaker|delegate|commissioner|chairman|chairwoman)\.?$/i;

/** First names that say a person was meant. Two words alone don't, because "climate change" is written the same way. */
const firstNames = new Set(
  `aaron abigail adam addison adelita adrian adriano aisha alan albert alejandro alex alexander alexandria alice alma
  alyssa amanda ami amy analilia andre andrea andrew andré andy angela angie ann anna anne anthony antonio ashley
  aumua ayanna barack barbara barry becca ben benjamin bennie bernard bernie beth betty beverly bob bobby bonnie
  brad bradley brandon brenda brendan brett brian brittany brooke bruce bryan burgess byron carl carlos carol
  caroline carolyn catherine cathy celeste charles charlie chellie cheryl chris chrissy christina christine
  christopher chuck chuy cindy clarence claudia clay cleo cory craig cynthia dan daniel danny darin darline darrell
  darren dave david deb debbie deborah debra delia dennis derek derrick diana diane dina donald donna doris dorothy
  doug douglas dwight eddie edward eleanor elena eli elijah elise elissa elizabeth ellen elon emanuel emilia emily
  emma eric erica erik erin ernest eugene evelyn everton frances francis fred frederica frederick gabe gabriel
  garland gary george gerald gilbert gina glenn gloria gordon greg gregorio gregory gwen hakeem haley hank harold
  harriet harry heather helen henry herbert hillary howard ian ilhan irene isaac jackie jacky jacob jacqueline
  jahana jake james jamie jan jane janelle janet janice jared jason jd jeanne jeff jeffrey jen jennifer jeremy
  jerome jerrold jerry jesse jessica jesus jesús jill jim jimmy joan joaquin jodey joe joel john johnny jon jonathan
  joni jordan jose joseph josh joshua joyce juan judith judy julia julie justin kamala karen kash kat katherine
  kathleen kathy katie keir keith kelly ken kenneth ketanji kevin kim kimberly kimberlyn kirsten kristen kristi
  kweisi kyle lamonica larry lateefah laura lauren lawrence leo leon leonard leslie linda lindsey lisa lizzie lloyd
  lois lori louis lucy luis lynn madeleine maggie marc marco marcy margaret maria mariannette marie marilyn mario
  marjorie mark marlin marsha martha martin mary matt matthew maurice maxine maxwell mazie megan melanie melissa
  michael michelle miguel mike mitch mitt molly monica mónica nancy nanette naomi natalie nathan nathaniel neal neil
  nellie nicholas nicolas nicole nikema nikki nina norma nydia oscar pablo pamela patricia patrick patty paul paula
  peggy pete peter phil philip phillip pramila rachel raja ralph ramon randall randy raphael rashida raul raymond
  rebecca richard rick ritchie robert roberta robin rodney roger ron ronald ronnie ronny rosa roy ruben rudy russ
  russell ruth ryan sally salud sam samantha samuel sandra sanford sara sarah scott sean seth shannon sharice sharon
  sheila sheldon shelley sheri sherrod shirley shomari shontel shri sonia sonya sophia stacey stanley steny
  stephanie stephen steve steven stuart suhas susan susie suzan suzanne sylvia tammy ted teresa terri terry theodore
  theresa thom thomas tim timothy tina todd tom tommy tony tracey tracy tricia troy tulsi usha val valerie vern
  veronica vicente vicki victoria vince vincent vladimir volodymyr walter wanda warren wayne wendy wesley william
  yassamin yvette yvonne zach zachary zoe`.split(/\s+/),
);

/** First names that are everyday words, places or parts of a last name too. "Virginia Foxx" is a person, and "Virginia Tech" isn't. */
const everydayNames = new Set(
  `abraham al amber angus april art august austin bill blake brooklyn bud buddy carolina carter chance charlotte
  chase chip christian cliff cooper crystal daisy dakota dale dallas dawn de dean del dick don drew dusty earl ed eve faith
  florence ford frank gay gene georgia ginger glen grace grant gus guy hal heath holly hope hunter iris ivy jack
  jackson jade jasmine jay jean jefferson joy june la lance laurel lee lily lincoln luz madison major mason max may
  melody miles montana morgan nick olive parker pat pearl penny pierce rand ray reed rich riley ro rob rose ruby
  rusty sandy savannah sherry skip sue summer sunny sydney tad taylor trent trey tyler van victor violet virginia
  wade will woody young`.split(/\s+/),
);

/**
 * Everyday words, places and companies that are the last name of some member of Congress or judge since 1789. On its
 * own such a word is a subject. "Rep. Hill" and "Tom Cotton" are still people.
 */
const everydayWords = new Set(
  `abbott alley angel archer ash austin back bacon ball bank banks barber baron bass battle bay beach beam bean bear
  beard bee beer bell belt bench berry best bill billings birch bird birmingham bishop black bliss block bloom blow
  board body bond bone boom booth boss box brace branch brand brazil brick bridge bridges bright bristol britain
  broad brown buck buffalo bull burn burns bush business butcher button buyer cable cage cake call camp cane cannon
  carpenter case castle cave chapel chase cherry child church clay cleveland cliff cloud clover coal coffee columbus
  cook corn cotton couch court coward crane credit crew crisp cross crow curry dale dallas day dayton deal dear deere
  delay denver dial diamond dice disney doe down drain driver drum duke dupont dyer eagle east edge elder england
  english erie evans fair fall farm farmer fields field finch fine fire fish fisher flag flint flood flower flowers
  food foot ford forest fort foster fountain fox france free freeman french frost gage gamble gas gates gear gift
  glass glen glove gold golden goldman good grand grant grants gravel graves gray green grey grove grow guest hail
  hale hall hammer hampton hand hard harness hatch haven hawk hay hazard head health heath hedge herd hill holland
  home hood hook hope horn hospital house houston hull hunt hunter hurt ice inch ireland irvine irving israel ivy
  jordan joy judge jury justice keen keep key keys kind king kitchen kite knight lake lamb lance land lane lansing
  law laws lawyer lay lead lent lie light lilly line link little loan lodge london long lord loud love low luck
  lyme main major mantle marble march mark market marsh mason may meadows means mercer mesa mile miles mill mills
  mine miner minor mix money moon moss mountain nail new nickel noble north northrop oaks oil old otter outlaw
  pace packer page paper park parker parkinson parks peace peak pearl peck pell penny pepper perkins person petty
  phoenix pickle pike pine place plank plant plants poland pond pool poor pope port porter post potter pound power
  powers press price priest prince pro proud quick race rain ray read ready real reed reno rice rich richmond rider
  ridge right risk river rivers road robin rochester rock roe roll root rose royal rule rush rust sachs sack sage
  sales salmon sample sand savage school scotland seed settle shake sharp shell shepherd sherman ship shore short
  shower silver singer slack small smart snow south space spain spark sparks spear speed stafford stamp star stark
  state steel stern stock stocks stockton stone storm story stout strange street strong summer summers swan sweat
  sweet swift swing talent tanner temple test title toledo toll tone tower town train treat trout trump trust tuck
  tucker turkey tyson vest wade wait wake wales walker wall walls war ward ware washington waste water waters way
  weaver wells west wheat wheeler white wild will wind wine wing winter wise wolf wonder wood woods word work works
  worth yellow york young center city count county figures pan self sessions station up valley`.split(
    /\s+/,
  ),
);

/** Words that join a subject and are in nobody's name. */
const joining = /^(of|for|the|and|in|on|to|by|with|from|or|vs)$/i;
/** Endings that follow a last name. */
const endings = /^(jr|sr|ii|iii|iv)\.?$/i;

export type Named = {
  /** "Pelosi" in "Nancy Pelosi" and in "Rep. Pelosi". */
  last: string;
  /** The names before it, where a row has to have one of them too, because the words may be about something else. */
  given?: string[];
  /** Written like any other words, so a subject comes first where a table is about them. */
  unlikely?: true;
};

/** The person a search may be for. Nothing for any other search. */
export function personIn(query: string): Named | undefined {
  const said = query
    .replace(/[“”"()]/g, ' ')
    .replaceAll('’', "'")
    .trim()
    .split(/[\s,]+/)
    .filter((word) => word && !endings.test(word));
  if (said.length > 6 || !said.every((word) => /^[\p{L}\p{M}.'-]+$/u.test(word))) return undefined;
  if (said.some((word) => joining.test(word))) return undefined;
  let at = 0;
  while (at < said.length && (titles.test(said[at]!) || everydayTitles.test(said[at]!))) at += 1;
  const names = said.slice(at);
  const last = names.at(-1);
  if (!last || last.length < 2 || last.endsWith('.')) return undefined;
  const given = names.slice(0, -1);
  const first = given[0]?.toLowerCase();
  if (said.slice(0, at).some((word) => titles.test(word))) return { last };
  const everyday = everydayWords.has(last.toLowerCase());
  if (!first) return everyday ? undefined : { last, ...(at ? {} : { unlikely: true }) };
  /* "Bernie Sanders" is a Bernard in some tables, so the last name is enough. "George Washington Bridge" has to be in a row. */
  if (firstNames.has(first)) return { last, ...(everyday ? { given } : {}) };
  const likely =
    everydayNames.has(first) ||
    /^\p{L}\.$/u.test(first) ||
    [given[0]!, last].every((word) => /^\p{Lu}/u.test(word));
  return { last, given, ...(likely ? {} : { unlikely: true }) };
}

const wordsOf = (text: string) =>
  withoutAccents(text)
    .toLowerCase()
    .split(/[\s,-]+/)
    .filter(Boolean);

/** Whether a row is for the person who was named: the whole last name, and a name before it where that is needed. */
export function isNamed({ last, given }: Named, rowLast: string, rowGiven: string[]): boolean {
  const lasts = wordsOf(rowLast);
  if (!wordsOf(last).every((word) => lasts.includes(word))) return false;
  if (!given) return true;
  const others = [...rowGiven.flatMap(wordsOf), ...lasts.slice(0, -1)];
  return given
    .flatMap(wordsOf)
    .some((word) =>
      /^\p{L}\.?$/u.test(word)
        ? given.length === 1 && others.some((other) => other.startsWith(word[0]!))
        : others.includes(word),
    );
}
