/** Whether a column has the text. Two or three letters are looked for as a word, because "ai" is also in "maintain". */
export function mentions(column: string, text: string): string {
  const said = text.trim().toLowerCase();
  return /^[a-z]{2,3}$/.test(said)
    ? `regexp_matches(lower(${column}), '\\b${said}s?\\b')`
    : `strpos(lower(${column}), '${text.toLowerCase().replaceAll("'", "''")}') > 0`;
}
