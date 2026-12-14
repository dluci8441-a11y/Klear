## Summary

Describe what this PR changes and why.

## Related Issue

- Closes #

## Safety & Architecture Checklist

- [ ] **Zero permanent deletes**: All deletion paths use `SafetyGuard.safe_trash` (`send2trash`) with receipt support.
- [ ] **Zero `sudo` / root privileges**: No privileged helpers, `sudo` invocations, or writes to `/System`, `/Library`, `/usr`, `/bin`, `/sbin`.
- [ ] **Zero background daemons & zero telemetry**: No persistent agents or background network calls.
- [ ] **Iron locks preserved**: Chat DBs/auth keys and proxy/VPN configs remain locked across all cleanup scopes.
- [ ] **Zero external URLs / bundlers in `frontend/`**: Plain browser ES modules (`frontend/js/modules/`) with no external CDN/network links.
- [ ] **Bilingual UI (`zh-CN` / `en`)**: Updated user-facing copy in both Chinese and English where applicable.

## Verification

- [ ] Ran `.venv/bin/python -m pytest -q` (all tests passing)
- [ ] Checked frontend syntax (`node --check`) and CSS brace balance
- [ ] Verified in dark & light appearance modes (if UI changed)
