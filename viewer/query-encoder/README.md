# Private query encoder

Run `node stage.mjs <wasm-bindgen-web-output>` here before bundling. The search server's
stager installs `vpack_enc.js` as `engine.mjs` and `vpack_enc_bg.wasm` under `.engine/`.
Use `--manifest <file>` with a trusted map of staged paths to SHA-256 digests and
`node stage.mjs --check --manifest <file>` to verify it. Run `node stage.mjs --clean`
to remove the staged files. Keep the bucket private.

The default `MODEL_SHA256` pins the uncompressed 384-dimensional BGE model
`bge_small_4l_384d_emb4h_body8_distilled.fsq1`. Before deploying, check the file with
`shasum -a 256` against the trusted model receipt and the pin in `wrangler.jsonc`.
The object at `MODEL_KEY` must contain those exact bytes. A digest mismatch makes
`/encode` return 503. For a replacement, update the pin with the new verified digest.

Through the service binding, POST `{"text":"harbor"}` to `/encode`. The response contains
`queryVector` and `queryVectorSpace` for a v2 hybrid search. GET `/health` reports whether
this isolate has loaded the model. It does not read R2 or certify inference.
