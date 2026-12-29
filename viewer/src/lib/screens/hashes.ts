/** Tells an identifier only a computer uses from one that people quote, by looking at the value itself. */

const hex = String.raw`(?=[\da-f]*\d)(?=[\da-f]*[a-f])[\da-f]{16,}`;
const uuid = String.raw`[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}`;
/** A digest or a UUID, alone or after a few words that say what it is of, such as “sha256:”. An address is neither. */
const digest = new RegExp(String.raw`^((?:[\w.]+[:_/-]){0,4}?)(${uuid}|${hex})$`, 'i');
/** A SHA-256 digest in base64, and a ULID. */
const packed = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)[\w+/-]{43}=?$/;
const ulid = /^[0-7](?=[^a-z]*[A-Z])[\dA-HJKMNP-TV-Z]{25}$/;

/** Whether text is a long made code. Docket, bill, case and account numbers are not, however long they are. */
export const isHash = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length <= 200 &&
  (digest.test(value) || packed.test(value) || ulid.test(value));

export const isSha256 = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);

/** Names of columns that lead a computer back to a file and tell a reader nothing. */
export const traceName =
  /(^|[_\s.-])(sha\d*|hash|digest|fingerprint|checksum|etag|uuid|guid|locator|locator[_\s]json)$/i;

/** Enough of a long code to tell it from its neighbours. */
export function shortHash(value: string): string {
  const [, before = '', code = value] = digest.exec(value) ?? [];
  return `${before}${code.slice(0, 8)}…`;
}
