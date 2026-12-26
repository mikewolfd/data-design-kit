/** Whether a search is for a person, so that tables of people can be offered by last name. */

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

/** First names that are everyday words or places too. "Virginia Foxx" is a person, and "Virginia schools" isn't. */
const everydayNames = new Set(
  `abraham al amber angus april art august austin bill blake brooklyn bud buddy carolina carter chance charlotte
  chase chip christian cliff cooper crystal daisy dakota dale dallas dawn dean dick don drew dusty earl ed eve faith
  florence ford frank gay gene georgia ginger glen grace grant gus guy hal heath holly hope hunter iris ivy jack
  jackson jade jasmine jay jean jefferson joy june lance laurel lee lily lincoln luz madison major mason max may
  melody miles montana morgan nick olive parker pat pearl penny pierce rand ray reed rich riley ro rob rose ruby
  rusty sandy savannah sherry skip sue summer sunny sydney tad taylor trent trey tyler van victor violet virginia
  wade will woody young`.split(/\s+/),
);

/** Words that join a subject and are in nobody's name. */
const joining = /^(of|for|the|and|in|on|to|by|with|from|or|vs)$/i;
/** Endings that follow a last name. */
const endings = /^(jr|sr|ii|iii|iv)\.?$/i;

export type Named = {
  /** "Pelosi" in "Nancy Pelosi" and in "Rep. Pelosi". */
  last: string;
  /** It could be a subject instead, so it counts as a person only when no table is about the last word. */
  unsure: boolean;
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
  const first = names[0]!.toLowerCase();
  if (said.slice(0, at).some((word) => titles.test(word))) return { last, unsure: false };
  if (names.length > 1 && firstNames.has(first)) return { last, unsure: false };
  const initial = names.length > 2 && /^\p{L}\.?$/u.test(first);
  /* "Ed Case" is written like a name, and "ed case" may not be one. A title is often written with a capital anyway. */
  const written = !at && [names[0]!, last].every((word) => /^\p{Lu}/u.test(word));
  return at > 0 || initial || (names.length > 1 && everydayNames.has(first))
    ? { last, unsure: !written }
    : undefined;
}
