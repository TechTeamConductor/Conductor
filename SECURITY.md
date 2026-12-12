# Security policy

## Reporting a vulnerability

Report it privately through GitHub: the **Security** tab, then **Report a vulnerability**
([direct link](https://github.com/TechTeamConductor/mkfastpdf/security/advisories/new)). Please do not open a public issue.

Include the file or input that triggers it, the version, and what you observed (crash, hang, wrong output, memory use).
You will get an acknowledgement within 7 days. A confirmed problem is fixed in a patch release and credited in the advisory unless you prefer otherwise.

## Supported versions

Only the latest release receives fixes while the project is on 0.x.

## What the project does about it

- The core crate is safe-by-construction Rust with no third-party dependencies.
- The page parser, inflate, content scanner and font code are fuzzed on every change to them and nightly.
- A malformed file must never panic the process or hang: this is checked on every pull request.
- Releases are published without stored tokens (trusted publishing), and every file carries signed build provenance and an SBOM.
