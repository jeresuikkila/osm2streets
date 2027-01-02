# Working on osm2streets

Open an issue or pull request at <https://github.com/jeresuikkila/osm2streets> (or check upstream <https://github.com/a-b-street/osm2streets> for original architecture background).

Read [how it works](docs/how_it_works.md).

## Pre-requisites

- Rust `1.85+` (Edition 2024) with target `wasm32-unknown-unknown` (`rustup target add wasm32-unknown-unknown`)
- [wasm-pack](https://rustwasm.github.io/wasm-pack/)
- Node.js `20+` and `npm`

## Running tests & benchmarks

```bash
# Run unit and 32 golden OSM network tests
cargo test --release -p osm2lanes -p osm2streets -p tests

# Run the railway LOD & serialization benchmark suite
cargo run --release -p tests --example eval_railways
```

## Running StreetExplorer locally

```bash
cd web
npm ci
npm run wasm
npm run dev
```

## Working on Lanework

```bash
cd lanework
npm ci
npm test
npm run typecheck
```

It needs no Rust or WASM build; see [`lanework/README.md`](lanework/README.md).

See the [`tests`](tests/) crate for representative OSM test scenarios and [`web/README.md`](web/README.md) for details on the web app.
