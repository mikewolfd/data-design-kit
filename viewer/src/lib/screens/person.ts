/** Whether a search is for a person, so that tables of people can be offered by last name. */

const titles =
  /^(sen|senator|rep|representative|congressman|congresswoman|judge|justice|secretary|president|gov|governor|mr|mrs|ms|dr)\.?$/i;

/**
 * First names that are common in the United States. Two words alone don't say that someone was meant: "climate change"
 * is written the same way. Names that are everyday words here, such as Bill, Grant, Will and Virginia, are left out.
 */
const firstNames = new Set(
  `aaron abigail adam adriano alan albert alex alexander alexandria alice alma amanda amy andre andrea andrew andy angela
  angie angus ann anna anne anthony antonio ashley barack barbara barry becca ben benjamin bernard bernie beth betty
  beverly bob bobby bonnie brad bradley brandon brenda brendan brett brian bruce bryan byron carl carlos carol caroline
  carolyn catherine cathy charles charlie cheryl chris christina christine christopher chuck cindy clarence claudia
  cory craig cynthia dale dan daniel danny darrell darren dave david deb deborah debbie debra dennis diana diane dick
  don donald donna doris dorothy doug douglas dwight ed eddie edward eleanor elena elise elizabeth ellen emily emma
  eric erica erik ernest eugene evelyn frances francis frank fred frederick gary gene george gerald gina gloria gordon
  greg gregory gus gwen hakeem hal harold harry heather helen henry herbert hillary howard ian ilhan irene isaac jack
  jackie jacob jacqueline jake james jamie jan jane janet janice jared jason jay jean jeff jeffrey jen jennifer jeremy
  jerome jerry jesse jessica jill jim jimmy joan joe joel john johnny jon jonathan jose joseph josh joshua joyce juan
  judith judy julia julie justin kamala karen katherine kathleen kathy katie keith kelly ken kenneth kevin kim
  kimberly kirsten kristen kyle larry laura lauren lawrence lee leo leon leonard leslie lisa lindsey linda lois lori
  louis lucy luis lynn marc marco margaret maria marie marilyn mario marjorie martha martin mary matt matthew maurice
  maxine megan melissa michael michelle miguel mike mitch mitt molly nancy naomi natalie nathan neal neil nicholas
  nicole nikki nina norma oscar pamela pat patricia patrick patty paul paula peggy pete peter phil philip phillip
  rachel ralph ramon randall randy raphael rashida raul ray raymond rebecca richard rick rob robert roberta robin
  rodney roger ron ronald ronny rosa roy ruben russell ruth ryan sally sam samantha samuel sandra sara sarah scott sean
  seth shannon sharon sheila sheldon shelley sherrod shirley sonia sophia stacey stanley stephanie stephen steve steven
  stuart sue susan suzanne sylvia tammy ted teresa terri terry theodore theresa thomas tim timothy tina todd tom tommy
  tony tracy tricia troy tulsi valerie vicki victor victoria vincent walter wanda warren wayne wendy wesley william
  yvette yvonne zach zachary zoe`.split(/\s+/),
);

/** Endings that follow a last name. */
const endings = /^(jr|sr|ii|iii|iv)\.?$/i;

/** The last name in a search for a person: "Pelosi" in "Nancy Pelosi" and in "Rep. Pelosi". Nothing for any other search. */
export function lastNameIn(query: string): string | undefined {
  const words = query
    .trim()
    .split(/[\s,]+/)
    .filter((word) => word && !endings.test(word));
  if (words.length < 2 || words.length > 4 || !words.every((word) => /^[\p{L}.'’-]+$/u.test(word)))
    return undefined;
  const first = words[0]!;
  if (!titles.test(first) && !firstNames.has(first.toLowerCase())) return undefined;
  const last = words.at(-1)!;
  return last.length > 1 && !last.endsWith('.') ? last : undefined;
}
