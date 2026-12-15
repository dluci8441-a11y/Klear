## Summary

Describe the change, motivation, and scope.

## Safety & Verification Checklist

- [ ] **Zero permanent deletes**: All file removals use `SafetyGuard.safe_trash` (`send2trash`) only (`os.remove` / `os.unlink` / `shutil.rmtree` / `rm -rf` are never introduced).
- [ ] **Zero `sudo` & zero background daemons**: Runs strictly under standard user privileges with no persistent background agents.
- [ ] **Zero external CDN & zero privacy leaks**: No external `https?://` assets in `frontend/` or CDN tags in `docs/index.html`; no personal paths or credentials.
- [ ] Frontend JS syntax & unit suite pass (`node --test tests/frontend_unit.mjs`).
- [ ] Full backend & safety test suite passes (`.venv/bin/python -m pytest -q`).
