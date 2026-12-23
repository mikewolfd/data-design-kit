# Quickstart: add your data without moving it

Your file stays on your own site. You write a short description of it, DDK checks the description against the file, and you ask for it to be included. The city in the example is made up.

You need Python 3.12 or later, and a Parquet file at a public `https` address. The server must let readers ask for part of a file (HTTP range requests) and send an `ETag`. Most web servers and storage services do both.

## Steps

1. **Install DDK.**

   ```sh
   pip install "data-design-kit[rdf] @ git+https://github.com/mikewolfd/data-design-kit"
   ```

2. **List your columns and their types**, from a copy of the file on your computer.

   ```sh
   python -c "import pyarrow.parquet as pq; print(pq.read_schema('permits.parquet'))"
   ```

3. **Describe your file.** Copy [permits.json](permits.json) and change it.

   | Name | What to write |
   | --- | --- |
   | `url` | Where the file is. `remote_key` is the last part of that address |
   | `public_base_url` | A folder on your site for the finished description. It can be new |
   | `businessName` | The name people will see |
   | `description` | What it covers, and what it leaves out |
   | `dataGranularityDescription` | What one row is |
   | `properties` | Every column, in the same order as the file. `logicalType` is `string`, `integer`, `number`, `boolean`, `date` or `timestamp`. `physicalType` is the type step 2 printed |
   | `owned_prefix` | Leave it as it is, unless you publish to S3 storage. The command needs a value here, and it does not appear in the result |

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
- **New columns or new wording:** edit `permits.json` and repeat step 5 with `--expected-prior-release-id` and the `release_id` from your present `current.json`. This stops two people from overwriting each other.

## When it doesn't pass

| Message | What to do |
| --- | --- |
| `A retained native field has a different explicit physical type` | A `physicalType` differs from the file. Compare it with step 2 |
| `An authored physical type is outside the selected Arrow mapping profile` | DDK doesn't know that spelling. Use the one step 2 printed. For a time with a time zone, see below |
| `Remote Parquet HEAD failed with HTTP 404` | Nothing is at `url` |
| `CAS precondition failed: 'current.json' already exists` | You have published before. See Later changes |
| `CATALOG-PUBLIC-NO-LOCAL-LEAK` | `public_base_url` is missing, or the text holds a path on your own computer |

A column that step 2 prints as `timestamp[us, tz=UTC]` has no `physicalType`. Write it like this:

```json
{ "name": "updated", "logicalType": "timestamp", "logicalTypeOptions": { "timezone": true, "defaultTimezone": "UTC", "format": "yyyy-MM-dd'T'HH:mm:ssXXX" } }
```

`tests/test_quickstart.py` runs steps 4 and 5, an update and the first four messages on a small file. The [federation guide](../../docs/federation.md) covers linking catalogs to each other.
