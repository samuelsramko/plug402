# Releasing plug402

Each language goes to its own registry through its own workflow, triggered by its own tag. Every
workflow first checks that the tag matches the package version and that the tagged commit is on
`main`, then runs that language's tests, and only then publishes, from a separate job that runs in
a GitHub environment.

| Language | Registry | Package | Tag | Workflow | Environment | Credentials |
|---|---|---|---|---|---|---|
| TypeScript | npm | `plug402` | `ts-vX.Y.Z` | [`release-npm.yml`](.github/workflows/release-npm.yml) | `npm` | trusted publishing (OIDC), provenance |
| Python | PyPI | `plug402` | `python-vX.Y.Z` | [`release-pypi.yml`](.github/workflows/release-pypi.yml) | `pypi` | trusted publishing (OIDC), PEP 740 attestations |
| Rust | crates.io | `plug402` | `rust-vX.Y.Z` | [`release-crates.yml`](.github/workflows/release-crates.yml) | `crates-io` | trusted publishing (OIDC), after a first publish by hand |
| Kotlin / JVM | Maven Central | `io.github.samuelsramko:plug402-{core,okhttp,ktor,web3j,sol4k}` | `kotlin-vX.Y.Z` | [`release-maven.yml`](.github/workflows/release-maven.yml) | `maven-central` | Central Portal user token and GPG key (environment secrets); released by hand on the portal |

No registry token is stored in the repository. npm, PyPI and crates.io use short-lived OIDC
credentials; only Maven Central, which has no trusted publishing, needs secrets, and only the
publish job of `release-maven.yml` sees them.

## One-time setup (owner)

Where things stand (2026-12-01):

| Registry | Done | Still to do |
|---|---|---|
| GitHub | environments `npm`, `pypi`, `crates-io`, `maven-central` exist | recommended: tag rules on each environment (below) |
| npm | 0.1.0 published by hand; under npm's new-package review (the registry shows a `0.0.0-stage` placeholder until it clears) | after the review: add the trusted publisher (step 2) |
| PyPI | pending publisher registered (`release-pypi.yml`, environment `pypi`) | nothing: the first `python-v*` tag publishes |
| crates.io | 0.1.0 published by hand (tag `rust-v0.1.0`) | add the trusted publisher (step 2) before the next `rust-v*` tag |
| Maven Central | the four secrets are in the `maven-central` environment | namespace `io.github.samuelsramko` must show *Verified* before the first `kotlin-v*` tag |

### GitHub environments (all registries)

Settings → Environments: `npm`, `pypi`, `crates-io`, `maven-central` (created). Recommended: in
each, under *Deployment branches and tags*, choose *Selected branches and tags* and add a tag rule:
`ts-v*`, `python-v*`, `rust-v*`, `kotlin-v*` respectively. Optionally add yourself as a *Required
reviewer* to approve every publish by hand. A tag ruleset (Settings → Rules → Rulesets, target
tags `*-v*`) can also restrict who may create and delete release tags.

### npm

1. Publish the first version by hand (a trusted publisher can only be added to an existing
   package; this needs your 2FA). In `ts/`: `npm ci --ignore-scripts && npm publish --access public`
   (`prepack` builds `dist/`). This first version has no provenance. *Done for 0.1.0; npm's
   review of the new package is pending.*
2. npmjs.com → package `plug402` → Settings → Trusted publishing → GitHub Actions:
   user `samuelsramko`, repository `plug402`, workflow filename `release-npm.yml`,
   environment `npm`.
3. Trusted-publishing configurations created after 2026-09-03 may default to *stage publish*: the
   workflow then stages the version, and you release it on npmjs.com with 2FA.
4. Recommended: Settings → Publishing access → *Require two-factor authentication and disallow
   tokens* (trusted publishing keeps working), and revoke any automation tokens.

### PyPI

pypi.org → Account settings → Publishing → *Add a new pending publisher* (GitHub): PyPI project
name `plug402`, owner `samuelsramko`, repository name `plug402`, workflow name
`release-pypi.yml`, environment name `pypi`. This works before the first upload: the first
successful run creates the project, and the pending publisher becomes a regular one. A pending
publisher does not reserve the name, so release soon after adding it. *Done: the pending publisher
is registered.*

### crates.io

1. Publish the first version by hand (trusted publishing works only for a crate that exists):
   crates.io → Account Settings → API Tokens → New token, scope `publish-new`, short expiry.
   `cargo login` (paste the token at the prompt), then in `rust/`: `cargo publish --locked`.
   Afterwards revoke the token on crates.io and run `cargo logout`. *Done for 0.1.0 (tag
   `rust-v0.1.0`, pushed before this workflow existed, so it ran nothing; do not re-tag).*
2. crates.io → crate `plug402` → Settings → Trusted Publishing → Add (GitHub): repository owner
   `samuelsramko`, repository name `plug402`, workflow filename `release-crates.yml`,
   environment `crates-io`.

### Maven Central

1. Register at [central.sonatype.com](https://central.sonatype.com). Namespaces → make sure
   `io.github.samuelsramko` is *Verified*: an account created by signing in with GitHub gets it
   verified; otherwise add it and verify it the GitHub way (create the temporary public repository
   named after the verification key that the portal shows, then delete it).
2. Account → *Generate User Token*: a username and password for uploads (not your login).
3. A GPG key with a passphrase: `gpg --full-generate-key`. Publish the public key, which Central
   uses to check the signatures: `gpg --keyserver keyserver.ubuntu.com --send-keys <key id>`.
4. Add the four secrets to the `maven-central` environment, named like the Gradle properties
   they become (GitHub shows the names uppercased; the workflow's lookups ignore case). *Done.*
   To replace one without printing it, for example:

   ```sh
   gpg --export-secret-keys --armor <key id> | gh secret set ORG_GRADLE_PROJECT_signingInMemoryKey --env maven-central -R samuelsramko/plug402
   gh secret set ORG_GRADLE_PROJECT_signingInMemoryKeyPassword --env maven-central -R samuelsramko/plug402   # prompts
   gh secret set ORG_GRADLE_PROJECT_mavenCentralUsername --env maven-central -R samuelsramko/plug402         # prompts
   gh secret set ORG_GRADLE_PROJECT_mavenCentralPassword --env maven-central -R samuelsramko/plug402         # prompts
   ```

   | Secret | Value |
   |---|---|
   | `ORG_GRADLE_PROJECT_mavenCentralUsername` | the user token's username |
   | `ORG_GRADLE_PROJECT_mavenCentralPassword` | the user token's password |
   | `ORG_GRADLE_PROJECT_signingInMemoryKey` | the ASCII-armored private key |
   | `ORG_GRADLE_PROJECT_signingInMemoryKeyPassword` | its passphrase |

   The publish job exposes each under the same environment variable name, which Gradle reads as
   a project property. Local builds need none of them: without a key, nothing is signed
   (`./gradlew build publishToMavenLocal` works as before).

## Release procedure

1. **Bump the version** of the language you release (keep the four in step where possible):
   - TypeScript: in `ts/`, `npm version X.Y.Z --no-git-tag-version` (updates `package.json` and
     `package-lock.json`).
   - Python: `version` in `python/pyproject.toml` and `__version__` in
     `python/src/plug402/__init__.py` (the workflow checks that both match).
   - Rust: `version` in `rust/Cargo.toml`, then `cargo check` in `rust/` so `Cargo.lock` records it
     (the workflow builds with `--locked`).
   - Kotlin: `version` in `kotlin/gradle.properties` (never a `-SNAPSHOT` for a release), and the
     dependency lines in `kotlin/README.md`.
2. **Land the bump on `main`** with green CI.
3. **Tag the commit on `main` and push the tag**:

   ```sh
   git switch main && git pull --ff-only
   git tag -a ts-vX.Y.Z -m "plug402 X.Y.Z for npm"     # or python-v, rust-v, kotlin-v
   git push origin ts-vX.Y.Z
   ```

4. **Watch the run** in the Actions tab and approve the publish job if the environment requires a
   reviewer. Then:
   - npm with *stage publish*: release the staged version on npmjs.com (2FA).
   - Maven Central: open [Deployments](https://central.sonatype.com/publishing/deployments), check
     the deployment (five components, signed), and click *Publish*. It reaches Maven Central in
     10 to 30 minutes.

If a run fails **before** the publish job, fix the problem on `main`, then move the tag:
`git push origin :refs/tags/ts-vX.Y.Z`, re-tag the fixed commit and push the tag again. If the
publish step itself succeeded, the version is taken for good on every registry: bump to a new
version instead of moving the tag.

## Verifying a release

- **npm**: `npm view plug402@X.Y.Z dist.attestations` lists the provenance attestation (SLSA
  provenance from `release-npm.yml`); the package page on npmjs.com shows the provenance badge.
  In a project that installed it, `npm audit signatures` checks the registry signatures and
  attestations.
- **PyPI**: each file on `https://pypi.org/project/plug402/X.Y.Z/#files` shows its attestation
  (publisher `release-pypi.yml`). Per file:
  `curl -s https://pypi.org/integrity/plug402/X.Y.Z/plug402-X.Y.Z-py3-none-any.whl/provenance`.
- **crates.io**: `https://crates.io/crates/plug402/X.Y.Z`; the API field `version.trustpub_data`
  (`curl -s -A "release-check" https://crates.io/api/v1/crates/plug402/X.Y.Z`) names the GitHub
  repository, run and commit for versions published by the workflow (it is `null` for the first,
  hand-published one). Docs build on `https://docs.rs/plug402/X.Y.Z`.
- **Maven Central**: [central.sonatype.com/namespace/io.github.samuelsramko](https://central.sonatype.com/namespace/io.github.samuelsramko)
  or search `io.github.samuelsramko`; the files and their `.asc` signatures are under
  `https://repo1.maven.org/maven2/io/github/samuelsramko/plug402-core/X.Y.Z/`.
