# Quota provider port

`engine.js` and `catalog.js` are generated from the compiled provider graph and bundled price table in [@slkiser/opencode-quota 6.3.0](https://www.npmjs.com/package/@slkiser/opencode-quota/v/6.3.0). Original MIT notice: [LICENSE](./LICENSE). Registry tarball SHA-256: `8c5cc8632ecf02a1b81ab951fabd3f6c6bb3281e3fafce2b8bf4542b617d4bd6`.

Regenerate using `bun scripts/build-quota-vendor.mjs /absolute/path/to/extracted/package` from the Token Pulse checkout. The script checks the package name/version. Generated JS imports only Node built-ins. The published package ships it; installation does not download or start another OpenCode plugin.

The port keeps the provider-specific API/CLI parsers, decimal amounts, reporting windows, custom-definition validation and bundled pricing. It supplies its own list-only preflight, account-scoped credential reads, fetch/cancellation, trusted CLI execution, and metering host. Every load has its own lexical engine; no global credential binding, key file, account pool scan, price downloads, global settings, telemetry, UI, database credential lookup, or snapshot persistence. Google uses the access token resolved by OpenCode, not a private refresh flow. Claude CLI mode reads quota from the selected executable's `auth status` output rather than the Keychain or a separate credential file.

`tests/quota-providers.test.ts` exercises the provider fetchers using synthetic replies, metering inputs, and a fake CLI; no live account is needed.
