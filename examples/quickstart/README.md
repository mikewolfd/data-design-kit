# Quickstart: add your data without moving it

Your file stays on your own site. You write a short description of it, DDK checks the description against the file, and you ask for it to be included. The city in the example is made up.

You need Python 3.12 or later, and a Parquet file at a public `https` address. The server must let readers ask for part of a file (HTTP range requests) and send an `ETag`. Most web servers and storage services do both.

## Steps

1. **Install DDK.**

   ```sh
   pip install "data-design-kit[rdf] @ git+https://github.com/mikewolfd/data-design-kit"
   ```

2. **Describe your file.** This reads the column names and types from the file and writes `permits.json`. It copies no rows.

   ```sh
   ddk describe https://data.example.org/permits.parquet --output permits.json
   ```

   Have several files? List their addresses one after another.

   It also checks whether visitors' browsers can read your file from this site. They need that to run questions on your data. If your server refuses, people can still find your data and open its rows. To allow it, set your server or storage service to do the following. Its settings may call this CORS.

   - Send `Access-Control-Allow-Origin: *` with the file, for `GET` and `HEAD` requests.
   - Answer range requests with status 206, for both `GET` and `HEAD`.
   - If it answers `OPTIONS` requests, allow the `Range` header. DDK doesn't check this one, and only some browsers ask.

3. **Add what only you know.** Open `permits.json` and replace each text that starts with `FILL IN`. [permits.json](permits.json) here is a finished example.

   | Name | What to write |
   | --- | --- |
   | `businessName` | The name people will see. DDK suggests one from the file name |
   | `description` | What the data covers, and what it leaves out |
   | `dataGranularityDescription` | What one row is |
   | `public_base_url` | A folder on your site for the finished description. It can be new. DDK suggests one beside your file |

   To explain a column, add a `description` to it, as the example does.

4. **Check it.** This compares the description with the file at its public address and copies no rows. It prints `DDK passed`, or says what doesn't match.

   ```sh
   ddk publish-external permits.json --output catalog --format human
   ```

5. **Put the description on your site.** Run this on your web server. Replace `/var/www/html/ddk` with the folder your site serves at `public_base_url`.

   ```sh
   ddk publish-external permits.json --output catalog --format human \
     --storage-root /var/www/html/ddk --publish
   ```

   Your catalog's address is `public_base_url` followed by `/current.json`. If you can't run commands on your server, skip this step.

6. **Ask to be included.** [Send a request](https://github.com/mikewolfd/data-design-kit/issues/new?template=add-data.yml) with that address, or paste your `permits.json`. The request is public and needs a GitHub account.

## Later changes

- **New rows, same columns:** replace your file. The description says the file can change (`"source_mode": "live_external"`), so you don't need to publish it again.
- **New columns or new wording:** edit `permits.json` (for new columns, repeat step 2 with a new file name) and repeat step 5 with `--expected-prior-release-id` and the `release_id` from your present `current.json`. This stops two people from overwriting each other.

## When it doesn't pass

| Message | What to do |
| --- | --- |
| `A retained native field has a different explicit physical type` | The file's column types have changed since step 2. Run step 2 again with a new file name, and copy your words across |
| `permits.json still needs your words` | A text still starts with `FILL IN`. The message says which |
| `DDK can't describe these columns` | Remove the columns it names, or save them as another type. A column with no values at all has no type |
| `Remote Parquet HEAD failed with HTTP 404` | Nothing is at `url` |
| `CAS precondition failed: 'current.json' already exists` | You have published before. See Later changes |
| `CATALOG-PUBLIC-NO-LOCAL-LEAK` | `public_base_url` is missing, or the text holds a path on your own computer |

`tests/test_quickstart.py` runs steps 2 to 5, an update and most of these messages on a small file. The [federation guide](../../docs/federation.md) covers linking catalogs to each other.
