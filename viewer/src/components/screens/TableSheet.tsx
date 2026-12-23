import type { ReadRequest } from '../../domain/types';
import { tableSource, wholeWords } from '../../lib/screens/sheet';
import type { WholeFile } from '../../lib/screens/use';
import { SheetDownload } from './SheetDownload';

/** A whole table as a spreadsheet, for a page that shows none of its rows as a table. */
export const TableSheet = ({
  read,
  name,
  total,
  file,
}: {
  read: ReadRequest;
  name: string;
  total?: string | undefined;
  file?: WholeFile | undefined;
}) => <SheetDownload source={tableSource(read)} {...wholeWords(total)} name={name} file={file} />;
