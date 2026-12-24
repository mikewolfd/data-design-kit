import { useState } from 'react';
import { SideScroll } from '../../../style-guide/src/components/SideScroll';
import { typeWords } from '../../lib/screens/names';
import type { Label } from '../../lib/screens/read';
import { ColumnPicker, Remove, toggled } from './ColumnPicker';

/** A table whose rows this site cannot open. The columns are real and the cells stay blank. */
export function EmptyTable({
  columns,
  start,
  why,
}: {
  columns: Label[];
  start: string[];
  why: string;
}) {
  const [chosen, setChosen] = useState(start);
  const [choosing, setChoosing] = useState(false);
  const table = chosen.flatMap((name) => columns.find((column) => column.name === name) ?? []);
  return (
    <>
      <ColumnPicker
        columns={columns}
        chosen={chosen}
        start={start}
        open={choosing}
        onOpen={setChoosing}
        onChoose={setChosen}
      >
        <p>{why}</p>
      </ColumnPicker>
      {table.length > 0 ? (
        <SideScroll label="Your table, scrolls sideways">
          <table className="table chosen">
            <thead>
              <tr>
                {table.map((column) => (
                  <th key={column.name} scope="col">
                    {column.label}
                    <small>{typeWords(column.type)}</small>
                    {choosing && (
                      <Remove
                        column={column}
                        onRemove={(name) => setChosen(toggled(chosen, name))}
                      />
                    )}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {[0, 1, 2].map((row) => (
                <tr key={row} aria-hidden="true">
                  {table.map((column) => (
                    <td key={column.name}>
                      <i className="gap" />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </SideScroll>
      ) : (
        <p>No columns chosen. Choose one above.</p>
      )}
      <p className="quiet" style={{ marginTop: 12 }}>
        These are the table’s real columns. The cells are empty because its rows aren’t here.
      </p>
    </>
  );
}
