# Third-party notices

Vant itself is MIT: see [LICENSE](LICENSE) and [LEGAL.md](LEGAL.md).
This file lists every third-party package the repository resolves, and the license
each one declares. The full license text of each package travels with it: npm keeps
it inside the package, so it is present wherever the package is installed.

Generated from `package-lock.json` by `node scripts/gen-attributions.js`.
Do not edit by hand: `node scripts/gen-attributions.js --check` fails when this file
and the lockfile disagree, and `npm run gen:attributions` rewrites it.

Counts: 4 shipped packages, 181 build-and-test-only packages, 3 licenses recorded as a file pointer.

## Shipped with Vant

These packages install when someone installs Vant. They are redistributed inside
the npm tarball, so their notices are an obligation of the published artifact.

| Package | Version | License |
| --- | --- | --- |
| gamestruct | 1.7.1 | MIT |
| jsqr | 1.4.0 | Apache-2.0 |
| qrcode-generator | 2.0.4 | MIT |
| yaml | 2.9.1 | ISC |

## Build and test only

`npm install vant-os` does not install these. They run linters, gates, generators and
the test wall, and their obligations apply to this repository, not to the consumer.

| Package | Version | License |
| --- | --- | --- |
| @babel/code-frame | 7.29.7 | MIT |
| @babel/compat-data | 7.29.7 | MIT |
| @babel/core | 7.29.16 | MIT |
| @babel/generator | 7.29.16 | MIT |
| @babel/helper-compilation-targets | 7.29.13 | MIT |
| @babel/helper-globals | 7.29.7 | MIT |
| @babel/helper-module-imports | 7.29.7 | MIT |
| @babel/helper-module-transforms | 7.29.16 | MIT |
| @babel/helper-string-parser | 7.29.15 | MIT |
| @babel/helper-validator-identifier | 7.29.7 | MIT |
| @babel/helper-validator-option | 7.29.7 | MIT |
| @babel/helpers | 7.29.16 | MIT |
| @babel/parser | 7.29.15 | MIT |
| @babel/template | 7.29.7 | MIT |
| @babel/traverse | 7.29.16 | MIT |
| @babel/types | 7.29.15 | MIT |
| @cacheable/memory | 2.2.0 | MIT |
| @cacheable/utils | 2.5.0 | MIT |
| @creadev.org/event | 0.4.1 | MIT |
| @creadev.org/tasks | 0.5.0 | MIT |
| @eslint-community/eslint-utils | 4.10.1 | MIT |
| @eslint-community/regexpp | 4.12.2 | MIT |
| @eslint/config-array | 0.23.7 | Apache-2.0 |
| @eslint/config-helpers | 0.7.0 | Apache-2.0 |
| @eslint/core | 1.2.1 | Apache-2.0 |
| @eslint/js | 10.0.1 | MIT |
| @eslint/object-schema | 3.0.5 | Apache-2.0 |
| @eslint/plugin-kit | 0.7.3 | Apache-2.0 |
| @humanfs/core | 0.19.2 | Apache-2.0 |
| @humanfs/node | 0.16.8 | Apache-2.0 |
| @humanfs/types | 0.15.0 | Apache-2.0 |
| @humanwhocodes/module-importer | 1.0.1 | Apache-2.0 |
| @humanwhocodes/retry | 0.4.3 | Apache-2.0 |
| @isaacs/nonrecursive-glob-match | 1.1.14 | BlueOak-1.0.0 |
| @jridgewell/gen-mapping | 0.3.13 | MIT |
| @jridgewell/remapping | 2.3.5 | MIT |
| @jridgewell/resolve-uri | 3.1.3 | MIT |
| @jridgewell/sourcemap-codec | 1.6.0 | MIT |
| @jridgewell/trace-mapping | 0.3.31 | MIT |
| @keyv/bigmap | 1.3.1 | MIT |
| @keyv/serialize | 1.1.1 | MIT |
| @puppeteer/browsers | 3.3.0 | Apache-2.0 |
| @resvg/resvg-js | 2.6.2 (optional) | MPL-2.0 |
| @resvg/resvg-js-android-arm-eabi | 2.6.2 (optional) | MPL-2.0 |
| @resvg/resvg-js-android-arm64 | 2.6.2 (optional) | MPL-2.0 |
| @resvg/resvg-js-darwin-arm64 | 2.6.2 (optional) | MPL-2.0 |
| @resvg/resvg-js-darwin-x64 | 2.6.2 (optional) | MPL-2.0 |
| @resvg/resvg-js-linux-arm-gnueabihf | 2.6.2 (optional) | MPL-2.0 |
| @resvg/resvg-js-linux-arm64-gnu | 2.6.2 (optional) | MPL-2.0 |
| @resvg/resvg-js-linux-arm64-musl | 2.6.2 (optional) | MPL-2.0 |
| @resvg/resvg-js-linux-x64-gnu | 2.6.2 (optional) | MPL-2.0 |
| @resvg/resvg-js-linux-x64-musl | 2.6.2 (optional) | MPL-2.0 |
| @resvg/resvg-js-win32-arm64-msvc | 2.6.2 (optional) | MPL-2.0 |
| @resvg/resvg-js-win32-ia32-msvc | 2.6.2 (optional) | MPL-2.0 |
| @resvg/resvg-js-win32-x64-msvc | 2.6.2 (optional) | MPL-2.0 |
| @types/estree | 1.0.11 | MIT |
| @types/json-schema | 7.0.15 | MIT |
| @typescript-eslint/eslint-plugin | 8.77.0 | MIT |
| @typescript-eslint/parser | 8.77.0 | MIT |
| @typescript-eslint/project-service | 8.77.0 | MIT |
| @typescript-eslint/scope-manager | 8.77.0 | MIT |
| @typescript-eslint/tsconfig-utils | 8.77.0 | MIT |
| @typescript-eslint/type-utils | 8.77.0 | MIT |
| @typescript-eslint/types | 8.77.0 | MIT |
| @typescript-eslint/typescript-estree | 8.77.0 | MIT |
| @typescript-eslint/utils | 8.77.0 | MIT |
| @typescript-eslint/visitor-keys | 8.77.0 | MIT |
| acorn | 8.19.0 | MIT |
| acorn-jsx | 5.3.2 | MIT |
| ajv | 6.15.0 | MIT |
| ansi-regex | 6.6.0 | MIT |
| ansi-styles | 6.2.3 | MIT |
| balanced-match | 4.0.4 | MIT |
| baseline-browser-mapping | 2.11.41 | Apache-2.0 |
| brace-expansion | 5.1.6 | MIT |
| browserslist | 4.29.6 | MIT |
| cacheable | 2.5.0 | MIT |
| caniuse-lite | 1.0.30001829 | CC-BY-4.0 |
| chromium-bidi | 157.0.8090-0 | Apache-2.0 |
| cliui | 9.0.1 | ISC |
| convert-source-map | 2.0.0 | MIT |
| crashtest | 1.4.0 | MIT |
| cross-spawn | 7.1.2 | MIT |
| debug | 4.4.3 | MIT |
| deep-is | 0.1.4 | MIT |
| devtools-protocol | 0.0.1724436 | BSD-3-Clause |
| electron-to-chromium | 1.5.496 | ISC |
| emoji-regex | 10.6.0 | MIT |
| escalade | 3.2.0 | MIT |
| escape-string-regexp | 4.0.0 | MIT |
| eslint | 10.17.0 | MIT |
| eslint-plugin-react-hooks | 7.1.1 | MIT |
| eslint-scope | 9.1.3 | BSD-2-Clause |
| eslint-visitor-keys | 3.4.3 | Apache-2.0 |
| eslint-visitor-keys | 5.0.1 | Apache-2.0 |
| espree | 11.2.0 | BSD-2-Clause |
| esquery | 1.7.0 | BSD-3-Clause |
| estraverse | 5.3.0 | BSD-2-Clause |
| esutils | 2.0.3 | BSD-2-Clause |
| eyestruct | 1.5.0 | MIT |
| fast-deep-equal | 3.1.3 | MIT |
| fast-json-stable-stringify | 2.1.0 | MIT |
| fast-levenshtein | 2.0.6 | MIT |
| fdir | 6.5.0 | MIT |
| file-entry-cache | 11.1.5 | MIT |
| find-up | 5.0.0 | MIT |
| flat-cache | 6.1.23 | MIT |
| flatted | 3.5.1 | ISC |
| gensync | 1.0.0-beta.2 | MIT |
| get-caller-file | 2.0.5 | ISC |
| get-east-asian-width | 1.7.0 | MIT |
| glob-parent | 6.0.2 | ISC |
| govstruct | 1.2.0 | MIT |
| hashery | 1.5.1 | MIT |
| hermes-estree | 0.25.1 | MIT |
| hermes-parser | 0.25.1 | MIT |
| hookified | 1.15.1 | MIT |
| hookified | 2.2.0 | MIT |
| ignore | 5.3.2 | MIT |
| ignore | 7.0.13 | MIT |
| imurmurhash | 0.1.4 | MIT |
| is-extglob | 2.1.1 | MIT |
| is-glob | 4.0.3 | MIT |
| isexe | 2.0.0 | ISC |
| js-tokens | 4.0.0 | MIT |
| jsesc | 3.1.0 | MIT |
| json-schema-traverse | 0.4.1 | MIT |
| json-stable-stringify-without-jsonify | 1.0.1 | MIT |
| json5 | 2.2.3 | MIT |
| keyv | 5.6.0 | MIT |
| levn | 0.4.1 | MIT |
| locate-path | 6.0.0 | MIT |
| lru-cache | 5.1.1 | ISC |
| memstruct | 1.0.0 | MIT |
| minimatch | 11.0.31 | BlueOak-1.0.0 |
| mitt | 3.0.1 | MIT |
| modern-tar | 0.8.7 | MIT |
| monoforge | 1.2.1 | SEE LICENSE IN LICENSE (see the LICENSE file in the package) |
| ms | 2.1.3 | MIT |
| natural-compare | 1.4.0 | MIT |
| node-releases | 2.0.67 | MIT |
| optionator | 0.9.4 | MIT |
| p-limit | 3.1.0 | MIT |
| p-locate | 5.0.0 | MIT |
| packstruct | 1.2.0 | SEE LICENSE IN LICENSE (see the LICENSE file in the package) |
| path-exists | 4.0.0 | MIT |
| path-key | 3.1.1 | MIT |
| picocolors | 1.1.1 | ISC |
| picomatch | 4.0.7 | MIT |
| poststruct | 1.7.0 | SEE LICENSE IN LICENSE (see the LICENSE file in the package) |
| prelude-ls | 1.2.1 | MIT |
| punycode | 2.3.1 | MIT |
| puppeteer-core | 25.19.0 | Apache-2.0 |
| qified | 0.10.1 | MIT |
| semver | 6.3.2 | ISC |
| semver | 7.8.6 | ISC |
| shebang-command | 2.0.0 | MIT |
| shebang-regex | 3.0.0 | MIT |
| string-width | 7.2.0 | MIT |
| string-width | 8.3.0 | MIT |
| strip-ansi | 7.2.0 | MIT |
| timestruct | 1.0.6 | MIT |
| tinyglobby | 0.2.17 | MIT |
| ts-api-utils | 2.5.0 | MIT |
| type-check | 0.4.0 | MIT |
| typed-query-selector | 2.12.4 | MIT |
| typescript | 5.9.3 | Apache-2.0 |
| update-browserslist-db | 1.4.0 | MIT |
| uri-js | 4.4.1 | BSD-2-Clause |
| webdriver-bidi-protocol | 1.0.2 | Apache-2.0 |
| which | 2.0.2 | ISC |
| word-wrap | 1.2.5 | MIT |
| wrap-ansi | 9.0.2 | MIT |
| ws | 8.23.4 | MIT |
| y18n | 5.0.8 | ISC |
| yallist | 3.1.1 | ISC |
| yargs | 18.2.0 | MIT |
| yargs-parser | 22.0.0 | ISC |
| yocto-queue | 0.1.0 | MIT |
| zod | 4.6.7 | MIT |
| zod-validation-error | 4.0.2 | MIT |

## Licenses recorded as a file pointer

The lockfile names a LICENSE file instead of an SPDX id for these packages. A
human read the reason; a new pointer value fails the generator until someone
decides, and an entry whose package is gone fails as stale.

| Package | Version | Lock value | Why this is accepted |
| --- | --- | --- | --- |
| monoforge | 1.2.1 | SEE LICENSE IN LICENSE | the struct-family tarball ships its own LICENSE file, so the lock records a pointer ("SEE LICENSE IN LICENSE") instead of an SPDX id |
| packstruct | 1.2.0 | SEE LICENSE IN LICENSE | the struct-family tarball ships its own LICENSE file, so the lock records a pointer ("SEE LICENSE IN LICENSE") instead of an SPDX id |
| poststruct | 1.7.0 | SEE LICENSE IN LICENSE | the struct-family tarball ships its own LICENSE file, so the lock records a pointer ("SEE LICENSE IN LICENSE") instead of an SPDX id |
