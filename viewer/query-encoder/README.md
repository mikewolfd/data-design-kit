# Private query encoder

Run `node stage.mjs <wasm-bindgen-web-output>` here before bundling. The search server's
stager installs `vpack_enc.js` as `engine.mjs` and `vpack_enc_bg.wasm` under `.engine/`.
Use `--manifest <file>` with a trusted map of staged paths to SHA-256 digests and
`node stage.mjs --check --manifest <file>` to verify it. Run `node stage.mjs --clean`
to remove the staged files. Keep the bucket private.

The row search deployment workflow defaults to `deploy_query_encoder=auto`. It stages and
checks the pinned encoder before deployment. A source-only engine revision skips the encoder
with a warning in the job summary. Ambiguous or invalid packages fail validation. Choose
`disabled` to leave the encoder unchanged even when a package is available.

The default `MODEL_SHA256` pins the uncompressed 256-dimensional PPLX-PCA256 model
`champion_bge_4l_h384_256d.fsq1`. Before deploying, check the file with
`shasum -a 256` against the trusted model receipt and the pin in `wrangler.jsonc`.
The object at `MODEL_KEY` must contain those exact bytes. A missing or mismatched digest makes
`/encode` return 503. For a replacement, update the pin with the new verified digest.

Each Worker initializes WASM once and keeps one verified model per bucket. It rejects objects over 48 MiB before reading their bodies. A model change waits for an idle slot. Requests for the replacement receive 503 while the previous handle is busy.

Through the service binding, POST `{"query":"harbor"}` to `/encode`. The response contains
the unit-length `vector`, `dim`, `space` and `elapsedMs`. Optional `expectedDim`, `expectedSpace` and a nonempty `queryPrefix` must match the model. The tokenizer applies its prefix once. GET `/health` reports whether
this isolate has loaded the model. It does not read R2 or certify inference.
