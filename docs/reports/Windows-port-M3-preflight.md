# OpenResearch Windows M3 Preflight / v0.6.0 Release Record

## Result

- **Final workflow run:** <https://github.com/NetBOOSS/OpenResearch/actions/runs/53023096465>
- **GitHub Release:** <https://github.com/NetBOOSS/OpenResearch/releases/tag/v0.6.0>
- **Gitee mirror:** <https://gitee.com/netboss/OpenResearch/releases/tag/v0.6.0>
- **Windows 12-item acceptance checklist:** `docs/releases/v0.6.0-acceptance.md`
- **Branch / tag:** `feature/windows-port-m3-preflight` / `v0.6.0`

## Pipeline

| Stage | Result |
|---|---|
| `build-macos` | Success, 11m51s |
| `build-windows` | Success, 11m38s |
| `publish` | Success, 8m51s |
| Gitee mirror sync | Success |

The workflow gates `publish` behind both platform builds, merges the two platform manifests into one `latest.json`, creates the GitHub Release, then syncs Gitee with `--keep 2`.

## Release Artifacts

| Artifact | Bytes | SHA-256 |
|---|---:|---|
| `OpenResearch.app.tar.gz` | 51,498,297 | `9a90a050210290605d78af49433dffedfc623c1412f39d76357cc1edb077484e` |
| `OpenResearch.app.tar.gz.sig` | 432 | `bccf9e3157d824b8029a7faa471560dbe9c9a7d217d9ec165d6d2fab8a959b06` |
| `OpenResearch_0.6.0_aarch64.dmg` | 50,001,327 | `c02800241f89bf5f7bbccff5b545e72bee49fb0d5313a9efc2e947a880c81502` |
| `OpenResearch_0.6.0_x64-setup.exe` | 35,749,440 | `37bfd81fb950ecd41d05f2c7d15c1824edba4a2ab4f1d78ea669f070d7d95346` |
| `OpenResearch_0.6.0_x64-setup.exe.sig` | 444 | `cd031cf62658f0a09d0c87771136be68f0854f3b1351ab5449e59d09fc365261` |
| `latest.json` | 1,896 | `efc96daebad15b74b843e98d4d659b80077adcd5706c40918cbedcd440c49600` |

## Validation

- Local `actionlint .github/workflows/windows-release.yml`: passed.
- Local `pnpm test`: 1,733 passed, 37 skipped; sidecar 45 passed.
- Local `cargo test --manifest-path src-tauri/Cargo.toml`: 484 passed, 8 ignored.
- Local `pnpm verify`: passed.
- GitHub Actions final run: all jobs success.
- Gitee mirror: 6 user assets uploaded and verified by the sync script; `latest.json` is present on both hosts.

## Remaining Risk

- Windows real-device acceptance is still pending; use the 12-item checklist above.
- GitHub Actions prints Node.js 20 deprecation warnings for several bundled actions; this is non-blocking for v0.6.0.
