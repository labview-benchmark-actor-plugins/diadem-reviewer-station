# Vendored: ecosystem requirements snapshot schema

The converter validates `ecosystem-requirements@1` snapshots against the
upstream schema pinned at the ecosystem merge commit below.

| File | Source path at the commit | Bytes | SHA-256 |
| --- | --- | --- | --- |
| `ecosystem-requirements.schema.json` | `requirements/ecosystem-requirements.schema.json` | 9502 | `83a7f68a79a803371fa3ae2e2a6e4dbdc7a8a924c6b7ad5e5aec2402c7208742` |

- Source repository: <https://github.com/svelderrainruiz/ecosystem>
- Commit: `97a1ea04fdc63c7102474abf9eda4b1a6513349b`

`test/vendored.test.mjs` verifies the file's byte count and SHA-256. The
converter does not modify the schema or fetch it at runtime.
The `.gitattributes` rule `vendor/ecosystem-requirements/*.json -text` preserves these bytes on checkout.
