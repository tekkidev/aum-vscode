# Releasing

The release workflow runs manually from `main` in `tekkidev/aum-vscode` and accepts
runs only from the repository owner. Pull-request and verification workflows do
not publish. The release job publishes the same VSIX that passed verification and
editor tests. Review the CodeQL results for the release commit before publishing.

## GitHub setup

1. Create the public repository `tekkidev/aum-vscode` with `main` as its default
   branch. When pushing this existing history, leave repository initialization
   options unchecked so GitHub does not create a second README or license.
2. In repository settings, enable private vulnerability reporting and Dependabot
   alerts. Check that secret scanning and push protection are enabled. Subscribe
   to the repository's security alerts so private reports reach the maintainer.
3. Allow the pinned actions and reusable workflows used by this repository.
   Run **Verify extension** and **CodeQL** on `main`. Use the committed CodeQL
   workflow for advanced setup and avoid enabling a duplicate default setup.
4. After the first successful run, protect `main` with the verification and CodeQL
   checks. Restrict force pushes and branch deletion.
5. Confirm that the documentation site, README screenshots and support links are
   publicly accessible before publishing to Marketplace.

## Trusted Publishing

Use the existing `vadikus` publisher. This repository needs its own Trusted
Publishing policy. A policy for another repository does not authorize this one.

1. Create a GitHub environment named `marketplace`. Restrict its deployment branch
   to `main` and configure approval rules as appropriate for the repository.
2. In Visual Studio Marketplace, open publisher `vadikus`, then **Trusted Publishing**.
   Create a policy with repository owner `tekkidev`, repository `aum-vscode`,
   workflow `publish.yaml` and environment `marketplace`.
3. In GitHub Actions, run **Release extension** on `main` with **dry_run** enabled.
   Download the `agent-usage-meter-vsix` artifact and test it locally.
4. Run the workflow again with **dry_run** disabled to publish. This requests an
   OIDC token instead of using a stored publishing credential.

For a private repository, complete the first successful OIDC token exchange within
48 hours of creating the Marketplace policy to activate it. A dry run does not
request an OIDC token and cannot activate the policy. Create the policy after
verification has passed if local testing needs more time.

For subsequent releases, update the package and lockfile versions and changelog
before running the workflow. Creating a GitHub tag or Release does not publish the
extension automatically.

## Install the release package locally

Extract `agent-usage-meter.vsix` from the workflow artifact, then install that file
with **Extensions: Install from VSIX** or the command line:

```sh
code --install-extension ./agent-usage-meter.vsix
```

Use `--force` to replace the same installed version and reload the window. The
source build uses `npm run package -- --out agent-usage-meter.vsix` to produce the
same filename. End users normally install through Visual Studio Marketplace.

See the [official publishing guide](https://code.visualstudio.com/api/working-with-extensions/publishing-extension#publish-with-github-actions-and-trusted-publishing).
