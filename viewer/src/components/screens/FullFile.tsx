import type { WholeFile } from '../../lib/screens/use';

/** Where to read rows that are too large for this site. It never promises a file the catalog does not point to. */
export function FullFile({ file }: { file?: WholeFile | undefined }) {
  return file ? (
    <a className="link strong" href={file.href}>
      {file.says}
    </a>
  ) : (
    <>The catalog doesn’t say where the original file is, so ask the publisher for it.</>
  );
}
