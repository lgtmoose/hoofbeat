# Security policy

Please report vulnerabilities privately with **Report a vulnerability** on this repository's Security tab, not in a public issue. If the button is missing, open an issue that asks a maintainer to get in touch, without details.

**In scope:** reading data with a project key, reaching another project's data, signing in as somebody else or doing more than a role allows, running code or filling memory with a crafted request, and leaking keys or personal data into logs.

**Not in scope:** sending false data with a valid project key. Browsers expose those keys, so treat what they send as untrusted.

## Check what you install

From the release after 0.3.0, GitHub signs which commit and workflow made each file and the image. With [GitHub's command line](https://cli.github.com):

```sh
gh attestation verify hoofbeat-linux-amd64 --repo lgtmoose/hoofbeat --signer-workflow lgtmoose/hoofbeat/.github/workflows/release.yml
gh attestation verify oci://ghcr.io/lgtmoose/hoofbeat:latest --repo lgtmoose/hoofbeat --signer-workflow lgtmoose/hoofbeat/.github/workflows/release.yml
```

The image also has a list of the software in it: `docker buildx imagetools inspect ghcr.io/lgtmoose/hoofbeat:latest --format "{{ json .SBOM }}"`.
