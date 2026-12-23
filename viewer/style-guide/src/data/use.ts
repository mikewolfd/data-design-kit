import type { Way } from '../components/UseIt';
import { product } from './brand';
import type { Dataset } from './types';
import { firstSentence, typeWords } from './words';

/** Ready-to-paste starts for the votes. The warning about Speaker elections is part of each one, because people copy the code and not the page. */
export function waysToUse(data: Dataset): Way[] {
  const columns = data.columns
    .map(
      (column) =>
        `- ${column.name} (${typeWords(column.type).toLowerCase()}): ${firstSentence(column.says ?? '') || (column.says ?? '').split(/[.;\n]/)[0]}`,
    )
    .join('\n');
  return [
    {
      name: 'Python',
      says: 'Lists the ten closest votes.',
      text: `import pandas as pd

votes = pd.read_parquet("roll_call_votes.parquet")

# Elections for Speaker name candidates and have no yes or no count.
votes = votes[votes["tally_kind"] != "candidates"]

votes["apart"] = (votes["yea"] - votes["nay"]).abs()
print(votes.nsmallest(10, "apart")[["vote_id", "vote_day", "question", "yea", "nay"]])`,
    },
    {
      name: 'R',
      says: 'Lists the ten closest votes.',
      text: `library(arrow)
library(dplyr)

read_parquet("roll_call_votes.parquet") |>
  # Elections for Speaker name candidates and have no yes or no count.
  filter(is.na(tally_kind) | tally_kind != "candidates") |>
  mutate(apart = abs(yea - nay)) |>
  slice_min(apart, n = 10, with_ties = FALSE) |>
  select(vote_id, vote_day, question, yea, nay)`,
    },
    {
      name: 'SQL',
      says: 'Runs in DuckDB. Lists the ten closest votes.',
      text: `SELECT vote_id, vote_day, question, yea, nay, abs(yea - nay) AS apart
FROM 'roll_call_votes.parquet'
-- Elections for Speaker name candidates and have no yes or no count.
WHERE tally_kind IS DISTINCT FROM 'candidates'
ORDER BY apart
LIMIT 10;`,
    },
    {
      name: 'AI assistant',
      prose: true,
      says: 'Paste this before your question, and attach the file. It tells the assistant what each column means and what the data can’t say.',
      text: `You are helping me read one dataset: ${data.title}, published by ${data.publisher}.

One row: ${firstSentence(data.row ?? '')}

Before you count:
- Elections for Speaker have no yes or no count. Leave out rows where tally_kind is "candidates", or use tallies.
- This data does not say how each member voted. That is in a separate dataset, member_votes, joined on vote_id.
- The Senate's files do not state totals by party.

When you answer, name the columns you used and show the rows behind any number. If these columns cannot answer my question, say so and stop. Do not fill gaps from memory.

Columns:
${columns}`,
    },
    {
      name: 'Citation',
      prose: true,
      says: 'Names the publisher and the definition you read. Add the file’s fingerprint once you have downloaded it.',
      text: `${data.publisher}. ${data.title}. Definition version 1.0.0. Shown by ${product.name}. Read December 22, 2026.`,
    },
  ];
}
