# Private query encoder

Run `node stage.mjs <wasm-bindgen-web-output>` here before bundling. The search server's
stager installs `vpack_enc.js` as `engine.mjs` and `vpack_enc_bg.wasm` under `.engine/`.
Use `--manifest <file>` with a trusted map of staged paths to SHA-256 digests and
`node stage.mjs --check --manifest <file>` to verify it. Run `node stage.mjs --clean`
to remove the staged files. Keep the bucket private. Set `MODEL_SHA256` to the lowercase
SHA-256 of the exact FSQ1 model to pin its bytes.

Through the service binding, POST `{"text":"harbor"}` to `/encode`. The response contains
`queryVector` and `queryVectorSpace` for a v2 hybrid search. GET `/health` reports whether
this isolate has loaded the model. It does not read R2 or certify inference.
