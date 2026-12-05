# Vendored: LBA's DETT reader

The converter reads DETT `.det` traces with LabVIEW Benchmark Actor's reader,
vendored here unchanged (ADR-0003, decision 2).

- Source repository: <https://github.com/svelderrainruiz/labview-benchmark-actor>
- Tag: `ext-v2.0.1`
- Commit: `da0d679a0c57318606ea018f1f7969aa8880d621`
- License: 0BSD (`ext-v2.0.1:LICENSE`, `ext-v2.0.1:package.json:7`); notice below.

| File | Source path at the tag | Bytes | SHA-256 |
| --- | --- | --- | --- |
| `nrbf.mjs` | `experiments/dett-timing/nrbf.mjs` | 24343 | `0d525afaff175e6d3e47f41b4be37038faf34cfdfa6e2948a89e16787162e3e3` |
| `dett-events.mjs` | `experiments/dett-timing/dett-events.mjs` | 9119 | `5e3e856a8828ba81e29ebf16e59266f69161b9213da16f6118f9751e172fe597` |

`test/vendored.test.mjs` checks that each file's SHA-256 equals this table.
`.gitattributes` marks `vendor/lba-dett/` as `-text`, so Git checks the files
out with the same bytes on every platform.

## Rule

The files are byte-for-byte copies of the tag. **A change is a new vendoring,
not an edit:** copy both files again from a new LBA tag, and update the tag,
commit, sizes and SHA-256 above in the same commit. Wrap or adapt the reader in
`src/dett.mjs`, never here.

## License notice

```text
BSD Zero Clause License

Copyright (c) 2026 Sergio Velderrain

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND
FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM
LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR
OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
PERFORMANCE OF THIS SOFTWARE.
```
