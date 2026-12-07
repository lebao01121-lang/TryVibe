<#
.SYNOPSIS
  TryVibe Cloud VTON Bundle Packager (Phương án A — Kaggle / Colab Free T4 16 GB, 0đ)

.DESCRIPTION
  Builds ONE pre-verified, Zero-PII cloud training archive strictly on D: drive:
    D:\github\TryVibe\.project-data\vton-train\tryvibe_cloud_train_bundle.zip

  Contents (POSIX `/` archive paths for 100% clean Linux Kaggle/Colab extraction):
    - ml/vton-train/*.py, pyproject.toml, README.md  (ZERO __pycache__, ZERO .env/keys)
    - dataset/train/{person,garment,person_agnostic,agnostic_mask}
    - dataset/val/{person,garment,person_agnostic,agnostic_mask}
    - dataset/metadata.jsonl, dataset/dataset-manifest.json
    - base_lora/tryvibe_catvton_lora.safetensors   (optional warm-start LoRA when -IncludeActiveLora is $true)
    - BUNDLE_MANIFEST.json

  Enforces:
    1. 100% D:-drive isolation for TEMP/TMP/staging/output (ZERO bytes written to C:).
    2. Mandatory `zero_pii_guard.py --self-test --scan-dir` before AND after staging.
    3. Mandatory `prepare_tryvibe_vton_dataset.py --verify-only` dataset integrity check.
    4. Post-zip archive audit (`testzip`, zero forbidden entries, zero Windows backslashes).

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts/package-vton-cloud-bundle.ps1
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts/package-vton-cloud-bundle.ps1 -RebuildDataset -Width 576 -Height 768
#>

[CmdletBinding()]
param(
    [string]$DatasetDir = "",
    [string]$OutputZip = "",
    [string]$CustomPairsDir = "",
    [int]$Width = 576,
    [int]$Height = 768,
    [bool]$IncludeActiveLora = $true,
    [switch]$RebuildDataset,
    [switch]$PreserveValSplit,
    [switch]$SkipHumanGate,
    [switch]$Help
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

# ------------------------------------------------------------------------------
# 1. Strict D:-Drive Path Isolation (ZERO bytes written to C:)
# ------------------------------------------------------------------------------
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$ProjectDataDir = Join-Path $RepoRoot ".project-data"
$TmpDir = Join-Path $ProjectDataDir "tmp"
$VtonTrainDataDir = Join-Path $ProjectDataDir "vton-train"
$ScriptsSourceDir = Join-Path $RepoRoot "ml\vton-train"

if ([string]::IsNullOrWhiteSpace($DatasetDir)) {
    $DatasetDir = Join-Path $VtonTrainDataDir "dataset"
}
if ([string]::IsNullOrWhiteSpace($OutputZip)) {
    $OutputZip = Join-Path $VtonTrainDataDir "tryvibe_cloud_train_bundle.zip"
}

foreach ($dir in @($ProjectDataDir, $TmpDir, $VtonTrainDataDir)) {
    if (-not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
}

$env:TEMP = $TmpDir
$env:TMP = $TmpDir
$env:TMPDIR = $TmpDir
$env:PYTHONDONTWRITEBYTECODE = "1"

function Write-Info([string]$Msg) { Write-Host "[TryVibe Bundle] $Msg" -ForegroundColor Cyan }
function Write-Ok([string]$Msg)   { Write-Host "[OK] $Msg" -ForegroundColor Green }
function Write-Warn([string]$Msg) { Write-Host "[WARN] $Msg" -ForegroundColor Yellow }
function Write-Err([string]$Msg)  { Write-Host "[ERROR] $Msg" -ForegroundColor Red }

function Assert-DDriveSafePath([string]$CandidatePath, [string]$Label) {
    $full = [System.IO.Path]::GetFullPath($CandidatePath)
    $repoDrive = ([System.IO.Path]::GetPathRoot($RepoRoot)).TrimEnd("\").ToUpperInvariant()
    $targetDrive = ([System.IO.Path]::GetPathRoot($full)).TrimEnd("\").ToUpperInvariant()
    if ($repoDrive -and $repoDrive -ne "C:" -and $targetDrive -eq "C:") {
        throw "DISK HYGIENE GUARD: Refusing $Label on C: drive ($full). Must remain under $ProjectDataDir ($repoDrive)."
    }
    return $full
}

function Resolve-TryVibePython {
    $candidates = @(
        (Join-Path $ProjectDataDir "vton-worker-venv\Scripts\python.exe"),
        (Join-Path $RepoRoot "services\ai-tryon\.venv\Scripts\python.exe"),
        (Join-Path $VtonTrainDataDir ".venv\Scripts\python.exe")
    )
    foreach ($c in $candidates) {
        if (Test-Path -LiteralPath $c) {
            return $c
        }
    }
    $pyCmd = Get-Command python -ErrorAction SilentlyContinue
    if ($pyCmd -and $pyCmd.Source -and ($pyCmd.Source -notmatch "WindowsApps\\python\.exe$")) {
        return $pyCmd.Source
    }
    throw "No usable Python interpreter found. Expected vton-worker-venv or services/ai-tryon/.venv."
}

if ($Help) {
    Write-Host ""
    Write-Host "TryVibe Cloud VTON Bundle Packager v2 (Kaggle / Colab Free T4 16GB - 0đ)" -ForegroundColor Yellow
    Write-Host "========================================================================" -ForegroundColor Yellow
    Write-Host "Usage:"
    Write-Host "  powershell -ExecutionPolicy Bypass -File scripts/package-vton-cloud-bundle.ps1"
    Write-Host "  powershell -ExecutionPolicy Bypass -File scripts/package-vton-cloud-bundle.ps1 -RebuildDataset"
    Write-Host "  powershell -ExecutionPolicy Bypass -File scripts/package-vton-cloud-bundle.ps1 -RebuildDataset -Width 576 -Height 768 -CustomPairsDir D:\github\TryVibe\.project-data\vton-train\custom-pairs"
    Write-Host "  powershell -ExecutionPolicy Bypass -File scripts/package-vton-cloud-bundle.ps1 -IncludeActiveLora:`$false"
    Write-Host "  powershell -ExecutionPolicy Bypass -File scripts/package-vton-cloud-bundle.ps1 -OutputZip D:\github\TryVibe\.project-data\vton-train\tryvibe_cloud_train_bundle.zip"
    Write-Host ""
    exit 0
}

if ($Width -lt 128 -or $Height -lt 128 -or ($Width % 8) -ne 0 -or ($Height % 8) -ne 0) {
    throw "Invalid target resolution ${Width}x${Height}: Width and Height must be >= 128 and divisible by 8."
}

$DatasetDir = Assert-DDriveSafePath -CandidatePath $DatasetDir -Label "DatasetDir"
$OutputZip = Assert-DDriveSafePath -CandidatePath $OutputZip -Label "OutputZip"
if (-not [string]::IsNullOrWhiteSpace($CustomPairsDir)) {
    $CustomPairsDir = Assert-DDriveSafePath -CandidatePath $CustomPairsDir -Label "CustomPairsDir"
}
$OutputZipParent = Split-Path -Parent $OutputZip
if (-not (Test-Path -LiteralPath $OutputZipParent)) {
    New-Item -ItemType Directory -Path $OutputZipParent -Force | Out-Null
}

$PythonExe = Resolve-TryVibePython
$ZeroPiiScript = Join-Path $ScriptsSourceDir "zero_pii_guard.py"
$PrepareScript = Join-Path $ScriptsSourceDir "prepare_tryvibe_vton_dataset.py"
$ActiveLoraPath = Join-Path $ProjectDataDir "ai-models\tryvibe-vton-lora\tryvibe_catvton_lora.safetensors"

if (-not (Test-Path -LiteralPath $ZeroPiiScript)) {
    throw "Missing required script: $ZeroPiiScript"
}
if (-not (Test-Path -LiteralPath $PrepareScript)) {
    throw "Missing required script: $PrepareScript"
}

Write-Info "Repo Root        : $RepoRoot"
Write-Info "Python           : $PythonExe"
Write-Info "Dataset          : $DatasetDir"
Write-Info "Target Size      : ${Width}x${Height}"
Write-Info "Custom Pairs Dir : $(if ([string]::IsNullOrWhiteSpace($CustomPairsDir)) { '<auto-detect .project-data/vton-train/custom-pairs>' } else { $CustomPairsDir })"
Write-Info "Include LoRA     : $IncludeActiveLora ($ActiveLoraPath)"
Write-Info "Output Zip       : $OutputZip"
Write-Info "TEMP / TMP       : $env:TEMP"

# ------------------------------------------------------------------------------
# 2. Optional Dataset Build (or Auto-Build if Missing)
# ------------------------------------------------------------------------------
$ManifestFile = Join-Path $DatasetDir "dataset-manifest.json"
$MetadataFile = Join-Path $DatasetDir "metadata.jsonl"

if ($RebuildDataset -or -not (Test-Path -LiteralPath $ManifestFile) -or -not (Test-Path -LiteralPath $MetadataFile)) {
    if (-not [string]::IsNullOrWhiteSpace($CustomPairsDir) -and (Test-Path -LiteralPath $CustomPairsDir)) {
        Write-Info "Running Zero-PII scan on CustomPairsDir ($CustomPairsDir)..."
        & $PythonExe $ZeroPiiScript --scan-dir $CustomPairsDir | Out-Null
        if ($LASTEXITCODE -ne 0) {
            throw "ZERO-PII GATE FAILED on CustomPairsDir $CustomPairsDir (exit code $LASTEXITCODE)!"
        }
        Write-Ok "Zero-PII Gate PASSED on CustomPairsDir."
    }
    Write-Info "Building Zero-PII TryVibe ${Width}x${Height} dataset into $DatasetDir..."
    $PrepareArgs = @(
        $PrepareScript,
        "--width", "$Width",
        "--height", "$Height",
        "--include-augmentations",
        "--output-dir", $DatasetDir
    )
    if ($RebuildDataset) {
        $PrepareArgs += "--rebuild"
    }
    if ($PreserveValSplit) {
        $PrepareArgs += "--preserve-val-split"
    }
    if (-not [string]::IsNullOrWhiteSpace($CustomPairsDir)) {
        $PrepareArgs += @("--custom-pairs-dir", $CustomPairsDir)
    }
    if ($SkipHumanGate) {
        $PrepareArgs += "--skip-human-gate"
    }
    & $PythonExe @PrepareArgs
    if ($LASTEXITCODE -ne 0) {
        throw "prepare_tryvibe_vton_dataset.py failed with exit code $LASTEXITCODE"
    }
    Write-Ok "Dataset prepared cleanly at $DatasetDir"
}

# ------------------------------------------------------------------------------
# 3. Pre-Staging Zero-PII Gate & Dataset Integrity Verification
# ------------------------------------------------------------------------------
Write-Info "Running Zero-PII Security Gate (--self-test + --scan-dir on dataset)..."
& $PythonExe $ZeroPiiScript --self-test --scan-dir $DatasetDir | Out-Null
if ($LASTEXITCODE -ne 0) {
    throw "ZERO-PII GATE FAILED on $DatasetDir (exit code $LASTEXITCODE). Aborting bundle creation!"
}
Write-Ok "Zero-PII Gate PASSED on dataset."

Write-Info "Verifying dataset manifest & split integrity (--verify-only)..."
& $PythonExe $PrepareScript --verify-only --output-dir $DatasetDir | Out-Null
if ($LASTEXITCODE -ne 0) {
    throw "Dataset verification failed on $DatasetDir (exit code $LASTEXITCODE)."
}
Write-Ok "Dataset manifest & split integrity PASSED."

# ------------------------------------------------------------------------------
# 4. Stage Strictly Allowlisted Files Inside D:\...\tmp\ (ZERO .env / __pycache__)
# ------------------------------------------------------------------------------
$StageId = "$(Get-Date -Format 'yyyyMMdd-HHmmss')-$PID"
$StagingDir = Join-Path $TmpDir "vton-cloud-bundle-stage-$StageId"
$TempZipPath = "$OutputZip.tmp.$PID"

$ForbiddenRegex = '(?i)(^|[/\\])(\.env(\.|$)|__pycache__|\.git|\.venv|atelier[-_]?private[-_]?tryon|temp[-_]?user[-_]?images|customer[-_]?tryon[-_]?uploads|pii[-_]?raw)|\.(pyc|pyo|key|pem|p12|pfx|secret)$'

try {
    $StageScriptsDir = Join-Path $StagingDir "ml\vton-train"
    $StageDatasetDir = Join-Path $StagingDir "dataset"
    New-Item -ItemType Directory -Path $StageScriptsDir -Force | Out-Null
    New-Item -ItemType Directory -Path $StageDatasetDir -Force | Out-Null

    # 4a. Copy allowlisted ml/vton-train scripts & metadata ONLY
    $IncludedScriptFiles = @()
    $ScriptAllowlist = Get-ChildItem -LiteralPath $ScriptsSourceDir -File | Where-Object {
        ($_.Extension -eq ".py" -or $_.Name -in @("pyproject.toml", "README.md")) -and
        ($_.Name -notmatch $ForbiddenRegex)
    } | Sort-Object Name

    if ($ScriptAllowlist.Count -lt 5) {
        throw "Expected at least 5 files in $ScriptsSourceDir, found $($ScriptAllowlist.Count)."
    }

    foreach ($file in $ScriptAllowlist) {
        Copy-Item -LiteralPath $file.FullName -Destination (Join-Path $StageScriptsDir $file.Name) -Force
        $IncludedScriptFiles += "ml/vton-train/$($file.Name)"
    }
    Write-Ok "Staged $($IncludedScriptFiles.Count) training scripts/docs into ml/vton-train/"

    # 4b. Copy allowlisted dataset manifests & train/val subdirectories
    foreach ($topFile in @("dataset-manifest.json", "metadata.jsonl")) {
        $src = Join-Path $DatasetDir $topFile
        if (-not (Test-Path -LiteralPath $src)) {
            throw "Required dataset manifest file missing: $src"
        }
        Copy-Item -LiteralPath $src -Destination (Join-Path $StageDatasetDir $topFile) -Force
    }

    $ImageExts = @(".png", ".jpg", ".jpeg", ".webp")
    $Counts = [ordered]@{}
    foreach ($split in @("train", "val")) {
        foreach ($bucket in @("person", "garment", "person_agnostic", "agnostic_mask")) {
            $srcSub = Join-Path $DatasetDir "$split\$bucket"
            $dstSub = Join-Path $StageDatasetDir "$split\$bucket"
            if (-not (Test-Path -LiteralPath $srcSub)) {
                throw "Required dataset split folder missing: $srcSub"
            }
            New-Item -ItemType Directory -Path $dstSub -Force | Out-Null

            $imgFiles = Get-ChildItem -LiteralPath $srcSub -File | Where-Object {
                ($ImageExts -contains $_.Extension.ToLowerInvariant()) -and
                ($_.FullName -notmatch $ForbiddenRegex)
            } | Sort-Object Name

            foreach ($img in $imgFiles) {
                Copy-Item -LiteralPath $img.FullName -Destination (Join-Path $dstSub $img.Name) -Force
            }
            $Counts["${split}_${bucket}"] = $imgFiles.Count
        }
    }

    if ($Counts["train_person"] -lt 1 -or $Counts["val_person"] -lt 1) {
        throw "Dataset split cannot be empty (train_person=$($Counts['train_person']), val_person=$($Counts['val_person']))."
    }
    foreach ($split in @("train", "val")) {
        $expected = $Counts["${split}_person"]
        foreach ($bucket in @("garment", "person_agnostic", "agnostic_mask")) {
            if ($Counts["${split}_${bucket}"] -ne $expected) {
                throw "Dataset split count mismatch in '$split': person=$expected vs ${bucket}=$($Counts["${split}_${bucket}"])."
            }
        }
    }
    Write-Ok "Staged Zero-PII dataset: train=$($Counts['train_person']) pairs, val=$($Counts['val_person']) pairs."

    # 4b2. Optional warm-start base LoRA staging (`base_lora/tryvibe_catvton_lora.safetensors`)
    $BaseLoraIncluded = $false
    $BaseLoraSha256 = $null
    $BaseLoraSizeBytes = 0
    if ($IncludeActiveLora) {
        if (Test-Path -LiteralPath $ActiveLoraPath) {
            & $PythonExe $ZeroPiiScript --check-path $ActiveLoraPath | Out-Null
            if ($LASTEXITCODE -ne 0) {
                throw "ZERO-PII GATE FAILED on ActiveLoraPath: $ActiveLoraPath"
            }
            $StageBaseLoraDir = Join-Path $StagingDir "base_lora"
            New-Item -ItemType Directory -Path $StageBaseLoraDir -Force | Out-Null
            $StagedLoraPath = Join-Path $StageBaseLoraDir "tryvibe_catvton_lora.safetensors"
            Copy-Item -LiteralPath $ActiveLoraPath -Destination $StagedLoraPath -Force
            $BaseLoraIncluded = $true
            $BaseLoraSha256 = (Get-FileHash -LiteralPath $StagedLoraPath -Algorithm SHA256).Hash.ToLowerInvariant()
            $BaseLoraSizeBytes = (Get-Item -LiteralPath $StagedLoraPath).Length
            Write-Ok "Staged active warm-start LoRA -> base_lora/tryvibe_catvton_lora.safetensors ($([math]::Round($BaseLoraSizeBytes / 1MB, 2)) MB)"
        }
        else {
            Write-Warn "IncludeActiveLora enabled, but active LoRA not found at $ActiveLoraPath — skipping warm-start LoRA."
        }
    }

    # 4c. Write non-PII BUNDLE_MANIFEST.json
    $RecommendedPreset = if ($Width -eq 512 -and $Height -eq 680) { "colab-t4-512" } else { "colab-t4" }
    $BundleManifest = [ordered]@{
        bundle_format             = "tryvibe_vton_cloud_bundle_v2"
        created_at_utc            = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
        zero_pii_verified         = $true
        resolution                = [ordered]@{ width = $Width; height = $Height }
        recommended_preset        = $RecommendedPreset
        recommended_kaggle_input  = "high-resolution-viton-zalando-dataset"
        recommended_kaggle_inputs = @("high-resolution-viton-zalando-dataset", "dresscode-high-resolution")
        public_mix_ratio_default  = 0.70
        base_lora_included        = $BaseLoraIncluded
        base_lora_path            = if ($BaseLoraIncluded) { "base_lora/tryvibe_catvton_lora.safetensors" } else { $null }
        base_lora_sha256          = $BaseLoraSha256
        base_lora_size_bytes      = $BaseLoraSizeBytes
        scripts_included          = $IncludedScriptFiles
        dataset_counts            = $Counts
        target_local_lora_file    = "tryvibe_catvton_lora.safetensors"
    }
    $BundleManifestPath = Join-Path $StagingDir "BUNDLE_MANIFEST.json"
    $BundleManifestJson = ($BundleManifest | ConvertTo-Json -Depth 5) + "`n"
    [System.IO.File]::WriteAllText($BundleManifestPath, $BundleManifestJson, [System.Text.UTF8Encoding]::new($false))

    # 4d. Final Zero-PII scan across the ENTIRE staging directory before zipping
    Write-Info "Running final Zero-PII Gate scan on complete staging tree..."
    & $PythonExe $ZeroPiiScript --scan-dir $StagingDir | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "ZERO-PII GATE FAILED on staging directory (exit code $LASTEXITCODE)!"
    }
    Write-Ok "Zero-PII Gate PASSED on entire bundle staging tree."

    # --------------------------------------------------------------------------
    # 5. Build Deterministic POSIX-Path ZIP Archive + Integrity & Security Audit
    # --------------------------------------------------------------------------
    Write-Info "Creating POSIX-compatible ZIP archive on D: drive..."
    $ZipBuilderPy = @'
import json
import os
import re
import sys
import zipfile
from pathlib import Path

staging_dir = Path(sys.argv[1]).resolve()
temp_zip = Path(sys.argv[2]).resolve()
forbidden_re = re.compile(
    r"(^|/)(\.env(\.|$)|__pycache__|\.git|\.venv|atelier[-_]?private[-_]?tryon|temp[-_]?user[-_]?images|customer[-_]?tryon[-_]?uploads|pii[-_]?raw)|\.(pyc|pyo|key|pem|p12|pfx|secret)$",
    re.IGNORECASE,
)

all_files = sorted(
    (p for p in staging_dir.rglob("*") if p.is_file()),
    key=lambda p: p.relative_to(staging_dir).as_posix(),
)

if temp_zip.exists():
    temp_zip.unlink()

with zipfile.ZipFile(temp_zip, mode="w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
    for fpath in all_files:
        arcname = fpath.relative_to(staging_dir).as_posix()
        if "\\" in arcname or forbidden_re.search(arcname):
            raise RuntimeError(f"Refusing forbidden archive entry: {arcname}")
        zf.write(fpath, arcname=arcname)

# Verify archive integrity & audit all member paths
with zipfile.ZipFile(temp_zip, mode="r") as zf:
    bad_member = zf.testzip()
    if bad_member is not None:
        raise RuntimeError(f"Corrupt ZIP entry detected: {bad_member}")
    names = zf.namelist()
    for name in names:
        if "\\" in name or forbidden_re.search(name):
            raise RuntimeError(f"Post-zip audit failed on entry: {name}")

    py_files = [n for n in names if n.startswith("ml/vton-train/") and n.endswith(".py")]
    train_person = [n for n in names if n.startswith("dataset/train/person/")]
    val_person = [n for n in names if n.startswith("dataset/val/person/")]
    base_lora_included = "base_lora/tryvibe_catvton_lora.safetensors" in names

    # Strict UTF-8 (BOM-free) validation of JSON manifests inside the archive
    for json_member in ("BUNDLE_MANIFEST.json", "dataset/dataset-manifest.json"):
        raw_bytes = zf.read(json_member)
        if raw_bytes.startswith(b"\xef\xbb\xbf"):
            raise RuntimeError(f"UTF-8 BOM detected in archive member: {json_member}")
        json.loads(raw_bytes.decode("utf-8"))

print(
    json.dumps(
        {
            "total_entries": len(names),
            "python_scripts": len(py_files),
            "train_person": len(train_person),
            "val_person": len(val_person),
            "base_lora_included": base_lora_included,
            "posix_paths_only": all("\\" not in n for n in names),
            "bom_free_json": True,
        }
    )
)
'@
    $AuditJson = ($ZipBuilderPy | & $PythonExe - $StagingDir $TempZipPath) -join "`n"
    if ($LASTEXITCODE -ne 0) {
        throw "Python ZIP builder/audit failed with exit code $LASTEXITCODE"
    }
    $Audit = $AuditJson | ConvertFrom-Json

    if (Test-Path -LiteralPath $OutputZip) {
        Remove-Item -LiteralPath $OutputZip -Force
    }
    Move-Item -LiteralPath $TempZipPath -Destination $OutputZip -Force

    # --------------------------------------------------------------------------
    # 6. Compute Exact Size & SHA-256 + Write Sidecar Checksum File
    # --------------------------------------------------------------------------
    $FileInfo = Get-Item -LiteralPath $OutputZip
    $Sha256 = (Get-FileHash -LiteralPath $OutputZip -Algorithm SHA256).Hash.ToLowerInvariant()
    $SizeBytes = $FileInfo.Length
    $SizeMb = [math]::Round($SizeBytes / 1MB, 2)

    $ShaFile = "$OutputZip.sha256"
    "$Sha256  $($FileInfo.Name)" | Set-Content -LiteralPath $ShaFile -Encoding ASCII

    Write-Host ""
    Write-Ok "=== TRYVIBE CLOUD VTON TRAINING BUNDLE READY (100% ZERO-PII, 100% D: DRIVE) ==="
    Write-Host "  Bundle Path : $OutputZip" -ForegroundColor White
    Write-Host "  SHA-256 File: $ShaFile" -ForegroundColor White
    Write-Host "  Exact Size  : $SizeMb MB ($SizeBytes bytes)" -ForegroundColor White
    Write-Host "  SHA-256     : $Sha256" -ForegroundColor White
    Write-Host "  Entries     : $($Audit.total_entries) files | $($Audit.python_scripts) Python scripts | train=$($Audit.train_person) | val=$($Audit.val_person) | base_lora=$($Audit.base_lora_included) | POSIX paths=$($Audit.posix_paths_only)" -ForegroundColor White
    Write-Host ""
    Write-Info "Next Steps (Phương án A — Kaggle Free T4 16GB, 0đ, 0 GB VITON-HD downloaded to laptop):"
    Write-Host "  1. Kaggle -> New Notebook -> Accelerator: GPU T4 x2 (or T4) + Internet ON"
    Write-Host "  2. + Add Input -> Search 'high-resolution-viton-zalando-dataset' (VITON-HD) AND Upload '$($FileInfo.Name)' as a Private Dataset"
    Write-Host "  3. Import 'ml/vton-train/notebooks/TryVibe_VTON_Train_Kaggle_T4.ipynb' -> Click 'Run All'"
    Write-Host "  4. Download ONLY 'tryvibe_catvton_lora.safetensors' (~3-15 MB) -> Run:"
    Write-Host "     powershell -ExecutionPolicy Bypass -File scripts/install-vton-lora.ps1 -LoraPath `"`$env:USERPROFILE\Downloads\tryvibe_catvton_lora.safetensors`"" -ForegroundColor Yellow
    Write-Host ""
}
finally {
    if (Test-Path -LiteralPath $TempZipPath) {
        Remove-Item -LiteralPath $TempZipPath -Force -ErrorAction SilentlyContinue
    }
    if (Test-Path -LiteralPath $StagingDir) {
        Remove-Item -LiteralPath $StagingDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
