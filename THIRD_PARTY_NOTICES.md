# Third-party notices

HyprLink embeds and links third-party software. This file records the
components that are bundled or linked in this repository and where their
license texts are preserved.

## LocalSend

- Project: LocalSend
- Source: <https://github.com/localsend/localsend>
- Pinned revision: `c9c3e3fc01fbf96a835838b067a30f51787344bc`
- Location: `third_party/localsend` (git submodule)
- Used crate: `packages/core` (`localsend`), features `discovery`
  (`default-features = false`)
- License: Apache License 2.0

The upstream `LICENSE` file is preserved unmodified in the submodule checkout
at `third_party/localsend/LICENSE`. The pinned source is not modified by
HyprLink; the engine crate integrates it through its public API.

The exact revision is also recorded in `deps.json` and verified by
`scripts/check-deps.sh`.

## Rust and JavaScript dependencies

Transitive Rust crates are pinned by `Cargo.lock` and JavaScript packages by
`bun.lock`. Their license texts remain in their upstream distributions; a
complete bundled-license audit is a release task.

## HyprLink's own license

Not yet declared. Until a project `LICENSE` is chosen, do not assume a license
for HyprLink's own code.
