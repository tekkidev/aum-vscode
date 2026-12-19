# Releasing

The repository owner can run **Release extension** manually from `main`.
The workflow publishes the verified VSIX to the selected registries.

1. Update the package version, lockfile and changelog.
2. Run the workflow for the release commit with the desired **registry** and
   **dry_run** enabled. Review verification and CodeQL results.
3. Download the `agent-usage-meter-vsix` artifact and test it in an isolated editor
   profile using **Extensions: Install from VSIX**.
4. Run the workflow for the same commit with **dry_run** disabled to publish.

Publishing uses OIDC with separate `marketplace` and `openvsx` environments.
Restrict both environments to `main` and register the workflow identity with each
registry before publishing. See the official
[Visual Studio Marketplace](https://code.visualstudio.com/api/working-with-extensions/publishing-extension#publish-with-github-actions-and-trusted-publishing)
and [Open VSX](https://github.com/eclipse-openvsx/openvsx/wiki/Trusted-Publishing)
Trusted Publishing guides.

The registry jobs publish independently. If one fails after the other succeeds,
select only the failed registry for the next run. Tags and GitHub Releases do not
publish the extension automatically.
