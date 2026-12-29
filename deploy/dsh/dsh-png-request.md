# PNG request compatibility for the Kneron serving endpoint

Failed task `06fc2907-dc9b-495c-9c7d-8094d7501646` crashed after reading two RGBA PNG screenshots. The installed dsh attachment service converts alpha-channel request images to WebP. The configured serving endpoint rejects that encoding with HTTP 400 `Failed to load image or audio file`; both original PNGs are accepted. Retries do not fix the encoding mismatch.

`dsh-png-request-plugin.mjs` converts only WebP request projections to lossless PNG, retaining dimensions and alpha. It updates byte accounting and content identity before dsh calculates its aggregate request budget. Stored images, input files, and installed upstream packages are unchanged. PNG can be larger than WebP: dsh's existing aggregate byte budget still applies; the original per-image byte target is a soft target, as in upstream's quality ladder.

Enable only on deployments using this endpoint. Append to the home Cordis patch (`~/.dsh/cordis.patch.yml`), substituting the checkout path if needed:

```yaml
- insert:
    - id: cowork-png-request
      name: '/home/max-chang/workspace/cowork/deploy/dsh/dsh-png-request-plugin.mjs'
```

New headless tasks load the patch immediately. Restart dsh-web when no jobs are active to activate it for web sessions. Remove the entry once the serving endpoint supports WebP. The plugin uses the existing sharp installation under `$DSH_PREFIX` (default `~/.local/share/dsh`) and installs nothing.

Validation: unmodified dsh reading both original screenshots reproduced the exact 400; the same dsh command with a plugin overlay exited 0 and described both screenshots. Ten repeat checks verified lossless pixels/alpha, updated byte count, deterministic identity, unchanged PNG results, cancellation, and restoration on plugin disposal.
