# Code signing

## Why sign

Windows 11 with Smart App Control (SAC) enabled blocks the execution of any
locally compiled or downloaded binary that is not signed by a trusted
publisher. Without a signature, WinCleaner simply does not launch for a user
with SAC enabled — which is the default on many recent Windows 11
installations. Signing the installers (MSI and NSIS) published in the releases
is therefore a condition of distribution, not a nice-to-have.

## SignPath, free for open source

[SignPath](https://signpath.org/) offers code signing free of charge to open
source projects through its OSS programme. The procedure:

1. Apply on the SignPath OSS programme page (see https://signpath.org/ for the
   current sign-up link).
2. Once accepted, SignPath provides an organization, a project and a signing
   policy (`organization-id`, `project-slug`, `signing-policy-slug`), plus an
   API token (`api-token`) to create from the SignPath portal.
3. Store those four values as GitHub repository secrets (Settings → Secrets and
   variables → Actions → New repository secret):
   - `SIGNPATH_API_TOKEN`
   - `SIGNPATH_ORGANIZATION_ID`
   - `SIGNPATH_PROJECT_SLUG`
   - `SIGNPATH_SIGNING_POLICY_SLUG`

## Use in the release workflow

`.github/workflows/release.yml` accepts either all four secrets or none. With
none, it publishes an explicitly unsigned release and keeps the unsigned note.
A partial configuration fails before building, identifying missing secret names
without logging values. Secrets are passed as environment values or action
inputs, never inserted into executable shell text.

With all four secrets, the workflow uploads both installers as a build artifact,
submits a request through the pinned
`signpath/github-action-submit-signing-request` action (v3; the read-only build
job grants it `actions: read` and `contents: read`, the permissions SignPath's
documentation lists for fetching that artifact), waits for completion
(`wait-for-completion: true`) and retrieves the output into `signed-installers/`.
The staging helper accepts nested artifact directories but requires exactly one
expected MSI and one expected NSIS executable. `scripts/verify-signatures.ps1`
then checks both with Windows `Get-AuthenticodeSignature`: each must have status
`Valid` and a signer certificate. Only these verified installers enter the draft
release; the portable executable remains unsigned, and the notes state that.

Publication happens after the workflow downloads all draft assets and verifies
their SHA-256 hashes against the final local files. A failed run leaves no public
release. A rerun can resume an unpublished draft, but refuses to alter an already
published release. See [Releasing](releasing.md) for the complete sequence.

## Alternative: Azure Trusted Signing

Azure Trusted Signing is a pay-per-use alternative (no hardware certificate to
manage): it requires an Azure subscription, an identity verified by Microsoft,
and the `azure/trusted-signing-action` action in the release workflow. It fits
if the project ever leaves the free scope of the SignPath OSS programme
(commercial organization, signing volume too high, and so on).
