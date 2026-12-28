"""Pydantic models and API contracts for Klear."""

from __future__ import annotations

from typing import Any, Literal
from pydantic import BaseModel, ConfigDict, Field


RiskLevel = Literal["low", "medium", "high"]
ScanScope = Literal[
    "auto_cleanup",
    "proxy_log_cleanup",
    "chat_cleanup",
    "leftover_cleanup",
    "app_uninstall",
    "launch_agent_cleanup",
    "manual_space",
    "manual_duplicate",
    "dev_artifact_cleanup",
    "ai_model_cleanup",
]


class CleanupItem(BaseModel):
    id: str
    category: str
    category_label: str
    name: str
    path: str
    size_bytes: int
    size_human: str
    what_is_it: str
    risk_level: RiskLevel
    after_delete: str
    default_checked: bool = False
    running_app: str | None = None
    is_blocked: bool = False
    block_reason: str | None = None
    is_system_resident: bool = False
    running_bundle_id: str | None = None
    can_graceful_quit: bool = False
    scope: ScanScope = "auto_cleanup"
    modified_days_ago: float | None = None


class ChatCleanupItem(BaseModel):
    id: str
    app_id: str
    app_name: str
    tier: Literal["temp_cache", "old_media"]
    tier_label: str
    name: str
    path: str
    size_bytes: int
    size_human: str
    what_is_it: str
    risk_level: RiskLevel
    after_delete: str
    default_checked: bool = False
    running_app: str | None = None
    is_blocked: bool = False
    block_reason: str | None = None
    modified_days_ago: float | None = None
    is_image: bool = False
    scope: ScanScope = "chat_cleanup"


class ChatAppSummary(BaseModel):
    app_id: str
    app_name: str
    installed: bool
    needs_fda: bool = False
    is_running: bool = False
    running_app: str | None = None
    bundle_id: str | None = None
    can_graceful_quit: bool = False
    root_path: str
    total_bytes: int
    total_human: str
    temp_cache_bytes: int
    temp_cache_human: str
    old_media_bytes: int
    old_media_human: str
    protected_core_bytes: int
    protected_core_human: str
    reclaimable_bytes: int
    reclaimable_human: str
    is_estimated: bool = False
    items: list[ChatCleanupItem] = Field(default_factory=list)


class ChatAppsScanResponse(BaseModel):
    scanned_at: str
    total_reclaimable_bytes: int
    total_reclaimable_human: str
    tip: str
    apps: list[ChatAppSummary]
    supported_apps: list[dict[str, str]] = Field(default_factory=list)


class CleanupScanResponse(BaseModel):
    scanned_at: str
    total_reclaimable_bytes: int
    total_reclaimable_human: str
    categories: list[dict[str, Any]]
    items: list[CleanupItem]
    read_only_notices: list[dict[str, Any]] = Field(default_factory=list)
    tcc_restricted_dirs: list[dict[str, str]] = Field(default_factory=list)
    needs_fda: bool = False


class DevArtifactItem(BaseModel):
    id: str
    artifact_type: str
    artifact_label: str
    project_name: str
    project_path: str
    path: str
    manifest_file: str
    size_bytes: int
    size_human: str
    modified_days_ago: float
    mtime_iso: str
    rebuild_hint: str
    is_blocked: bool = False
    block_reason: str | None = None
    scope: Literal["dev_artifact_cleanup"] = "dev_artifact_cleanup"


class DevArtifactsScanResponse(BaseModel):
    scanned_at: str
    root_path: str
    min_age_days: int
    total_reclaimable_bytes: int
    total_reclaimable_human: str
    items: list[DevArtifactItem]
    type_counts: dict[str, int] = Field(default_factory=dict)
    skipped_count: int = 0


class AIModelItem(BaseModel):
    id: str
    provider: str
    provider_label: str
    name: str
    variant: str = ""
    path: str
    size_bytes: int
    size_human: str
    modified_days_ago: float
    mtime_iso: str
    can_trash: bool = True
    is_cli_managed: bool = False
    remove_command: str = ""
    note: str = ""
    is_blocked: bool = False
    block_reason: str | None = None
    scope: ScanScope = "ai_model_cleanup"


class AIModelsScanResponse(BaseModel):
    scanned_at: str
    total_bytes: int
    total_human: str
    trashable_bytes: int
    trashable_human: str
    cli_managed_bytes: int
    cli_managed_human: str
    provider_counts: dict[str, int] = Field(default_factory=dict)
    items: list[AIModelItem] = Field(default_factory=list)
    supported_providers: list[dict[str, str]] = Field(default_factory=list)


class SpaceChildEntry(BaseModel):
    name: str
    path: str
    is_dir: bool
    size_bytes: int
    size_human: str
    percent: float
    parent_percent: float = 0.0


class SpaceEntry(BaseModel):
    name: str
    path: str
    is_dir: bool
    size_bytes: int
    size_human: str
    logical_size_bytes: int | None = None
    logical_size_human: str | None = None
    is_sparse: bool = False
    percent: float
    can_trash: bool
    block_reason: str | None = None
    mtime: float | None = None
    mtime_iso: str | None = None
    children: list[SpaceChildEntry] = Field(default_factory=list)


class SpaceTypeBucket(BaseModel):
    key: str
    label: str
    size_bytes: int
    size_human: str
    percent: float
    file_count: int
    large_filter_key: str = "all"


class SpaceLensResponse(BaseModel):
    current_path: str
    real_path: str
    parent_path: str | None
    breadcrumbs: list[dict[str, str]]
    total_size_bytes: int
    total_size_human: str
    top_entries: list[SpaceEntry]
    large_files: list[SpaceEntry]
    skipped_permission_count: int
    skipped_symlink_count: int
    scanned_at: str
    space_trend: dict[str, Any] | None = None
    file_type_breakdown: list[SpaceTypeBucket] = Field(default_factory=list)
    tcc_restricted_dirs: list[dict[str, str]] = Field(default_factory=list)


class DuplicateScanRequest(BaseModel):
    path: str
    min_size_kb: int = Field(default=1, ge=0)


class DuplicateFileEntry(BaseModel):
    path: str
    name: str
    mtime: float
    mtime_iso: str
    can_trash: bool
    block_reason: str | None = None


class DuplicateGroup(BaseModel):
    group_id: str
    sha256: str
    size_bytes: int
    size_human: str
    wasted_bytes: int
    wasted_human: str
    has_different_names: bool = False
    is_image: bool = False
    files: list[DuplicateFileEntry]


class DuplicateScanResponse(BaseModel):
    target_path: str
    scanned_at: str
    funnel: dict[str, int]
    total_groups: int
    total_wasted_bytes: int
    total_wasted_human: str
    groups: list[DuplicateGroup]


class LeftoverItem(BaseModel):
    id: str
    name: str
    display_name: str = ""
    location_type: str
    path: str
    size_bytes: int
    size_human: str
    what_is_it: str
    risk_level: RiskLevel = "medium"
    after_delete: str
    default_checked: bool = False
    matched_hint: str
    confidence: Literal["high", "low"] = "high"
    days_inactive: int = 0
    resolved_bundle_id: str | None = None
    notice: str = "请先在访达中核对，确认软件已彻底不再使用后再勾选"
    is_blocked: bool = False
    block_reason: str | None = None


class LeftoverScanResponse(BaseModel):
    scanned_at: str
    installed_apps_count: int
    installed_bundle_ids_sample: list[str]
    total_size_bytes: int
    total_size_human: str
    items: list[LeftoverItem]


class AppAssociatedItem(BaseModel):
    id: str
    name: str
    location_type: str
    path: str
    size_bytes: int
    size_human: str
    explain: str
    can_trash: bool = True
    block_reason: str | None = None


class InstalledAppItem(BaseModel):
    id: str
    name: str
    display_name: str
    bundle_id: str | None = None
    version: str = ""
    app_path: str
    has_icon: bool = False
    app_size_bytes: int
    app_size_human: str
    associated_size_bytes: int
    associated_size_human: str
    total_size_bytes: int
    total_size_human: str
    is_protected: bool = False
    protect_reason: str | None = None
    is_shortcut: bool = False
    is_running: bool = False
    running_app: str | None = None
    can_graceful_quit: bool = False
    last_used_iso: str | None = None
    days_since_last_used: int | None = None
    last_used_label: str | None = None
    is_unused_90d: bool = False
    arch: str = "unknown"
    arch_label: str = ""
    is_intel_only: bool = False
    install_source: Literal["app_store", "homebrew_cask", "standalone"] = "standalone"
    install_source_label: str = "独立安装"
    brew_cask_token: str | None = None
    brew_uninstall_command: str = ""
    associated_items: list[AppAssociatedItem] = Field(default_factory=list)


class InstalledAppsScanResponse(BaseModel):
    scanned_at: str
    apps_count: int
    total_size_bytes: int
    total_size_human: str
    items: list[InstalledAppItem]


class LocalSnapshotItem(BaseModel):
    name: str
    timestamp_label: str
    kind: str
    delete_command: str = ""


class LocalSnapshotsResponse(BaseModel):
    checked_at: str
    count: int
    has_snapshots: bool
    snapshots: list[LocalSnapshotItem]
    thin_command: str
    notice: str
    purgeable_bytes: int = 0
    purgeable_human: str = "0 B"
    explanation: str = ""


class SimilarImageScanRequest(BaseModel):
    path: str
    sensitivity: Literal["strict", "relaxed"] = "strict"
    min_size_kb: int = Field(default=10, ge=0)


class SimilarImageEntry(BaseModel):
    path: str
    name: str
    size_bytes: int
    size_human: str
    width: int
    height: int
    resolution: str
    format_label: str
    mtime: float
    mtime_iso: str
    is_recommended_keep: bool = False
    can_trash: bool = True
    block_reason: str | None = None


class SimilarImageGroup(BaseModel):
    group_id: str
    max_distance: int
    reclaimable_bytes: int
    reclaimable_human: str
    files: list[SimilarImageEntry]


class SimilarImageScanResponse(BaseModel):
    target_path: str
    sensitivity: Literal["strict", "relaxed"]
    scanned_at: str
    total_images_scanned: int
    skipped_cloud_count: int = 0
    total_groups: int
    total_reclaimable_bytes: int
    total_reclaimable_human: str
    groups: list[SimilarImageGroup]


class LaunchAgentItem(BaseModel):
    id: str
    label: str
    display_name: str
    plist_path: str
    scope_level: Literal["user", "system_global"]
    run_at_load: bool
    keep_alive: bool
    program_path: str | None = None
    program_exists: bool = True
    is_orphaned: bool = False
    is_protected: bool = False
    protect_reason: str | None = None
    can_trash: bool = False
    block_reason: str | None = None
    explain: str = ""
    is_disabled: bool = False
    can_toggle: bool = False


class LaunchAgentsScanResponse(BaseModel):
    scanned_at: str
    total_count: int
    orphaned_count: int
    user_count: int
    system_count: int
    items: list[LaunchAgentItem]


class TrashRequest(BaseModel):
    paths: list[str]
    scope: ScanScope = "auto_cleanup"
    duplicate_groups: list[list[str]] | None = None


class TrashItemResult(BaseModel):
    path: str
    real_path: str | None = None
    status: Literal["trashed", "blocked", "error"]
    size_bytes: int = 0
    reason: str | None = None
    item_id: str | None = None
    trash_path: str | None = None
    restore_available: bool = True
    needs_fda: bool = False


class TrashResponse(BaseModel):
    receipt_id: str
    timestamp: str
    scope: ScanScope
    trashed_count: int
    blocked_count: int
    error_count: int
    reclaimed_bytes: int
    reclaimed_human: str
    results: list[TrashItemResult]


class PathRequest(BaseModel):
    path: str


class ExclusionRequest(BaseModel):
    path: str
    note: str | None = None


class RestoreRequest(BaseModel):
    receipt_id: str
    item_id: str | None = None
    item_index: int | None = Field(default=None, ge=0)
    trash_path: str | None = None
    original_path: str | None = None


class QuitAppRequest(BaseModel):
    bundle_id: str | None = None
    app_name: str | None = None


class PreferencesPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    theme_mode: Literal["system", "light", "dark"] = "dark"
    accent: Literal["blue", "graphite", "green", "amber", "purple"] = "blue"
    density: Literal["comfortable", "compact"] = "comfortable"
    large_file_threshold_mb: Literal[100, 200, 500, 1024] = 200
    pinned_space_dirs: list[str] = Field(default_factory=list, max_length=2)
    display_name: str = Field(default="", max_length=32)
    language: Literal["system", "zh-CN", "en"] = "system"


class ReleaseOpenRequest(BaseModel):
    url: str = Field(default="", max_length=512)


class LaunchAgentToggleRequest(BaseModel):
    plist_path: str = Field(..., min_length=1, max_length=1024)
    action: Literal["disable", "enable"]


class DomainProbeRequest(BaseModel):
    domain: str = Field(..., min_length=1, max_length=255)


class ConfigImportRequest(BaseModel):
    preferences: dict[str, Any] | None = None
    exclusions: list[dict[str, Any]] | None = None
    mode: Literal["merge", "replace"] = "merge"
