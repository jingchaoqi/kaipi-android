# kaipi core

Source: https://github.com/jingchaoqi/kaipi (MIT)
Exact commit: REVISION. Dependency definitions: pyproject.toml and uv.lock.

Release: [v0.3.0](https://github.com/jingchaoqi/kaipi/releases/tag/v0.3.0).
Packaged files match the official `kaipi-0.3.0-py3-none-any.whl` byte for byte.
Release wheel SHA-256: `40ac413a510fe3cfd0a744c1cd83c1d01e42f5a7e41db726b84d614d5c3189b8`.

`app/src/main/assets/runtime/kaipi/` is an **unmodified** copy of the upstream
package. Do not edit it. Run `python3 scripts/update-core.py [ref]` to update.
Android adaptation belongs outside this directory. Rebuild the runtime when
upstream dependencies change, then test the packaged application.
