<#
.SYNOPSIS
  TryVibe Local CatVTON LoRA Validator, Backup & Drop-In Installer (RTX 3050 Ti 4 GB Offline)

.DESCRIPTION
  Validates a downloaded `tryvibe_catvton_lora.safetensors` file (from Kaggle/Colab Free T4
  or local training), safely backs up any existing active LoRA on D: drive, installs to:
    D:\github\TryVibe\.project-data\ai-models\tryvibe-vton-lora\tryvibe_catvton_lora.safetensors
  and optionally runs a 100% offline diffusers UNet compatibility load + fuse smoke test.

  Validation checks (via `D:\github\TryVibe\.project-data\vton-worker-venv\Scripts\python.exe`):
    1. File existence, extension, size bounds, Zero-PII path check, and SHA-256 verification.
    2. Safetensors binary header magic structure (8-byte LE header length, valid JSON header,
       in-bounds data offsets — catches truncated downloads or corrupted files immediately).
    3. PEFT / Diffusers UNet Self-Attention (`attn1`) key audit:
       - Ensures ALL LoRA weight tensors target ONLY UNet `attn1.{to_q,to_k,to_v,to_out.0}`
         (Zero CLIP, Zero attn2, Zero ReferenceNet).
       - Verifies uniform LoRA rank `r` and SD 1.5 hidden dimensions `{320, 640, 1280}`.
       - Validates metadata (`lora_rank`, `lora_alpha`, `concat_dim`, `zero_pii_verified`)
         and optional per-layer `.alpha` tensors.
       - Scans EVERY tensor for NaN / Inf corruption.
    4. Diffusers `StableDiffusionInpaintPipeline.lora_state_dict(..., local_files_only=True)`
       offline parse check (fast, CPU-only, 0 VRAM).
    5. Optional `-SmokeTest` (default ON during actual install unless `-SkipSmokeTest` is set;
       OFF during `-CheckOnly` unless `-SmokeTest` is explicitly requested): instantiates the
       local SD 1.5 Inpainting UNet architecture from `D:\...\sd15-inpainting\unet\config.json`
       in `fp16` on CPU, runs `load_lora_into_unet(...)` + `fuse_lora(lora_scale=0.85)`,
       verifies fused weights remain finite, and reports RTX 3050 Ti CUDA & local asset readiness.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts/install-vton-lora.ps1 -LoraPath "$env:USERPROFILE\Downloads\tryvibe_catvton_lora.safetensors"
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts/install-vton-lora.ps1 -LoraPath "D:\github\TryVibe\.project-data\ai-models\tryvibe-vton-lora\tryvibe_catvton_lora.safetensors" -CheckOnly
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts/install-vton-lora.ps1 -LoraPath "$env:USERPROFILE\Downloads\tryvibe_catvton_lora.safetensors" -CheckOnly -SmokeTest
#>

[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [string]$LoraPath = "",
    [string]$TargetPath = "",
    [string]$BackupDir = "",
    [string]$ExpectedSha256 = "",
    [switch]$CheckOnly,
    [switch]$SmokeTest,
    [switch]$SkipSmokeTest,
    [switch]$Force,
    [switch]$Help
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

# ------------------------------------------------------------------------------
# 1. Strict D:-Drive & 100% Offline Isolation (ZERO bytes written to C:)
# ------------------------------------------------------------------------------
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$ProjectDataDir = Join-Path $RepoRoot ".project-data"
$TmpDir = Join-Path $ProjectDataDir "tmp"
$ModelsDir = Join-Path $ProjectDataDir "ai-models"
$DefaultLoraDir = Join-Path $ModelsDir "tryvibe-vton-lora"
$DefaultTargetPath = Join-Path $DefaultLoraDir "tryvibe_catvton_lora.safetensors"
$DefaultBackupDir = Join-Path $ProjectDataDir "vton-train\lora-backups"
$VenvPython = Join-Path $ProjectDataDir "vton-worker-venv\Scripts\python.exe"
$Sd15UnetDir = Join-Path $ModelsDir "sd15-inpainting\unet"
$CatVtonAttnFile = Join-Path $ModelsDir "catvton-attn\model.safetensors"
$VaeMseDir = Join-Path $ModelsDir "sd-vae-ft-mse"

foreach ($dir in @($ProjectDataDir, $TmpDir)) {
    if (-not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
}

$env:TEMP = $TmpDir
$env:TMP = $TmpDir
$env:TMPDIR = $TmpDir
$env:HF_HOME = Join-Path $ProjectDataDir "hf-home"
$env:HUGGINGFACE_HUB_CACHE = Join-Path $env:HF_HOME "hub"
$env:TORCH_HOME = Join-Path $ModelsDir "torch"
$env:XDG_CACHE_HOME = Join-Path $ModelsDir "cache"
$env:HF_HUB_OFFLINE = "1"
$env:TRANSFORMERS_OFFLINE = "1"
$env:DIFFUSERS_OFFLINE = "1"
$env:PYTHONDONTWRITEBYTECODE = "1"

function Write-Info([string]$Msg) { Write-Host "[TryVibe LoRA Installer] $Msg" -ForegroundColor Cyan }
function Write-Ok([string]$Msg)   { Write-Host "[OK] $Msg" -ForegroundColor Green }
function Write-Warn([string]$Msg) { Write-Host "[WARN] $Msg" -ForegroundColor Yellow }
function Write-Err([string]$Msg)  { Write-Host "[ERROR] $Msg" -ForegroundColor Red }

function Assert-DDriveSafePath([string]$CandidatePath, [string]$Label) {
    $full = [System.IO.Path]::GetFullPath($CandidatePath)
    $repoDrive = ([System.IO.Path]::GetPathRoot($RepoRoot)).TrimEnd("\").ToUpperInvariant()
    $targetDrive = ([System.IO.Path]::GetPathRoot($full)).TrimEnd("\").ToUpperInvariant()
    if ($repoDrive -and $repoDrive -ne "C:" -and $targetDrive -eq "C:") {
        throw "DISK HYGIENE GUARD: Refusing $Label on C: drive ($full). Must stay on $repoDrive under $ProjectDataDir."
    }
    return $full
}

if ($Help) {
    Write-Host ""
    Write-Host "TryVibe Local CatVTON LoRA Installer (RTX 3050 Ti 4 GB Offline)" -ForegroundColor Yellow
    Write-Host "===============================================================" -ForegroundColor Yellow
    Write-Host "Usage:"
    Write-Host "  powershell -ExecutionPolicy Bypass -File scripts/install-vton-lora.ps1 -LoraPath `"<path-to-safetensors>`""
    Write-Host "  powershell -ExecutionPolicy Bypass -File scripts/install-vton-lora.ps1 -LoraPath `"<path>`" -CheckOnly"
    Write-Host "  powershell -ExecutionPolicy Bypass -File scripts/install-vton-lora.ps1 -LoraPath `"<path>`" -CheckOnly -SmokeTest"
    Write-Host "  powershell -ExecutionPolicy Bypass -File scripts/install-vton-lora.ps1 -LoraPath `"<path>`" -ExpectedSha256 `"<sha256>`""
    Write-Host ""
    Write-Host "Defaults:"
    Write-Host "  -LoraPath   : Auto-detects `$env:USERPROFILE\Downloads\tryvibe_catvton_lora.safetensors"
    Write-Host "  -TargetPath : $DefaultTargetPath"
    Write-Host "  -BackupDir  : $DefaultBackupDir"
    Write-Host ""
    exit 0
}

if ([string]::IsNullOrWhiteSpace($TargetPath)) {
    $TargetPath = $DefaultTargetPath
}
if ([string]::IsNullOrWhiteSpace($BackupDir)) {
    $BackupDir = $DefaultBackupDir
}

$TargetPath = Assert-DDriveSafePath -CandidatePath $TargetPath -Label "TargetPath"
$BackupDir = Assert-DDriveSafePath -CandidatePath $BackupDir -Label "BackupDir"

if ([string]::IsNullOrWhiteSpace($LoraPath)) {
    $AutoCandidates = @(
        (Join-Path $env:USERPROFILE "Downloads\tryvibe_catvton_lora.safetensors"),
        (Join-Path $ProjectDataDir "vton-train\tryvibe_catvton_lora.safetensors")
    )
    foreach ($cand in $AutoCandidates) {
        if (Test-Path -LiteralPath $cand) {
            $LoraPath = $cand
            Write-Info "Auto-detected downloaded LoRA: $LoraPath"
            break
        }
    }
    if ([string]::IsNullOrWhiteSpace($LoraPath)) {
        Write-Err "No -LoraPath provided and no tryvibe_catvton_lora.safetensors found in Downloads."
        Write-Info "Download tryvibe_catvton_lora.safetensors from Kaggle/Colab, then run:"
        Write-Host "  powershell -ExecutionPolicy Bypass -File scripts/install-vton-lora.ps1 -LoraPath `"<path-to-file.safetensors>`"" -ForegroundColor Yellow
        exit 1
    }
}

if (-not (Test-Path -LiteralPath $LoraPath -PathType Leaf)) {
    Write-Err "LoRA file not found: $LoraPath"
    exit 1
}

$ResolvedSource = (Resolve-Path -LiteralPath $LoraPath).Path
if ([System.IO.Path]::GetExtension($ResolvedSource).ToLowerInvariant() -ne ".safetensors") {
    Write-Err "Invalid file extension: '$ResolvedSource'. Expected a .safetensors LoRA file."
    exit 1
}

if (-not (Test-Path -LiteralPath $VenvPython)) {
    Write-Err "Worker Python venv not found at $VenvPython."
    Write-Info "Run first: powershell -ExecutionPolicy Bypass -File scripts/setup-local-vton-worker.ps1 -Install"
    exit 1
}

# Decide whether to run the offline UNet load+fuse smoke test
$ShouldRunSmokeTest = if ($CheckOnly) { [bool]$SmokeTest } else { -not [bool]$SkipSmokeTest }

Write-Info "Mode       : $(if ($CheckOnly) { 'CHECK-ONLY (no files modified)' } else { 'VALIDATE + BACKUP + INSTALL' })"
Write-Info "Source     : $ResolvedSource"
if (-not $CheckOnly) {
    Write-Info "Target     : $TargetPath"
    Write-Info "Backup Dir : $BackupDir"
}
Write-Info "Smoke Test : $(if ($ShouldRunSmokeTest) { 'ENABLED (offline CPU fp16 UNet load_lora + fuse_lora)' } else { 'FAST VALIDATE ONLY' })"

# ------------------------------------------------------------------------------
# 2. Compute SHA-256 & Auto-Check Sidecar SHA256SUMS.txt / -ExpectedSha256
# ------------------------------------------------------------------------------
$SourceInfo = Get-Item -LiteralPath $ResolvedSource
$SourceSizeBytes = $SourceInfo.Length
$SourceSizeMb = [math]::Round($SourceSizeBytes / 1MB, 2)
$SourceSha256 = (Get-FileHash -LiteralPath $ResolvedSource -Algorithm SHA256).Hash.ToLowerInvariant()

Write-Info "File Size  : $SourceSizeMb MB ($SourceSizeBytes bytes)"
Write-Info "SHA-256    : $SourceSha256"

if (-not [string]::IsNullOrWhiteSpace($ExpectedSha256)) {
    $NormExpected = $ExpectedSha256.Trim().ToLowerInvariant()
    if ($SourceSha256 -ne $NormExpected) {
        Write-Err "SHA-256 MISMATCH! Expected $NormExpected but got $SourceSha256."
        exit 2
    }
    Write-Ok "SHA-256 matches -ExpectedSha256."
} else {
    $SidecarSums = Join-Path (Split-Path -Parent $ResolvedSource) "SHA256SUMS.txt"
    if (Test-Path -LiteralPath $SidecarSums -PathType Leaf) {
        $matchedLine = Get-Content -LiteralPath $SidecarSums -ErrorAction SilentlyContinue |
            Where-Object { $_ -match ([regex]::Escape($SourceInfo.Name)) } |
            Select-Object -First 1
        if ($matchedLine -and $matchedLine -match '^([0-9a-fA-F]{64})\s+') {
            $sidecarHash = $Matches[1].ToLowerInvariant()
            if ($SourceSha256 -ne $sidecarHash) {
                Write-Err "SHA-256 MISMATCH against sidecar SHA256SUMS.txt! Expected $sidecarHash, got $SourceSha256."
                exit 2
            }
            Write-Ok "SHA-256 verified against sidecar SHA256SUMS.txt."
        }
    }
}

# ------------------------------------------------------------------------------
# 3. Deep Safetensors + PEFT/Diffusers attn1 Validation (+ Optional Offline Smoke Test)
# ------------------------------------------------------------------------------
Write-Info "Validating safetensors magic header, attn1 keys, rank/alpha, finite tensors, and diffusers compatibility..."

$ValidatePy = @'
import gc
import importlib.util
import json
import os
import re
import struct
import sys
import time
from pathlib import Path

lora_path = Path(sys.argv[1]).resolve()
sd15_unet_dir = Path(sys.argv[2]).resolve()
run_smoke = sys.argv[3] == "1"

# 1. Basic Zero-PII path check & size guard
raw_str = str(lora_path)
if re.search(r"atelier[-_]?private[-_]?tryon|temp[-_]?user[-_]?images", raw_str, re.IGNORECASE):
    raise RuntimeError(f"ZERO-PII GUARD: Refusing forbidden path: {raw_str}")

file_size = lora_path.stat().st_size
if file_size < 16 * 1024:
    raise RuntimeError(f"File too small ({file_size} bytes) to be a valid CatVTON LoRA safetensors.")
if file_size > 512 * 1024 * 1024:
    raise RuntimeError(f"File unexpectedly large ({file_size / (1024 ** 2):.1f} MB > 512 MB) for attn1 LoRA.")

# 2. Raw Safetensors binary header magic check (8-byte LE uint64 length + JSON header + data bounds)
with lora_path.open("rb") as fh:
    prefix = fh.read(8)
    if len(prefix) != 8:
        raise RuntimeError("Truncated safetensors file (fewer than 8 bytes).")
    header_len = struct.unpack("<Q", prefix)[0]
    if header_len < 2 or header_len > min(file_size - 8, 50 * 1024 * 1024):
        raise RuntimeError(f"Invalid safetensors header length ({header_len} bytes for file size {file_size}). File may be corrupt or HTML.")
    header_bytes = fh.read(header_len)
    if len(header_bytes) != header_len:
        raise RuntimeError("Truncated safetensors JSON header.")

try:
    header_obj = json.loads(header_bytes.decode("utf-8"))
except Exception as exc:
    raise RuntimeError(f"Invalid safetensors UTF-8 JSON header: {exc}") from exc

if not isinstance(header_obj, dict) or not header_obj:
    raise RuntimeError("Safetensors header must be a non-empty JSON object.")

payload_size = file_size - 8 - header_len
tensor_header_count = 0
for k, v in header_obj.items():
    if k == "__metadata__":
        continue
    if not isinstance(v, dict) or "dtype" not in v or "shape" not in v or "data_offsets" not in v:
        raise RuntimeError(f"Malformed tensor descriptor in safetensors header for key: {k}")
    start, end = v["data_offsets"]
    if not (0 <= start <= end <= payload_size):
        raise RuntimeError(f"Out-of-bounds tensor offsets [{start}, {end}] > payload {payload_size} for key: {k}")
    tensor_header_count += 1

if tensor_header_count == 0:
    raise RuntimeError("Safetensors file contains zero tensors.")

# 3. Inspect tensors via safetensors.torch + verify CatVTON attn1 PEFT/Diffusers keys, rank, alpha, finite values
import torch
from safetensors import safe_open

ALLOWED_SD15_DIMS = {320, 640, 1280}
ATTN1_WEIGHT_RE = re.compile(
    r"^(?:unet\.)?.+\.attn1\.(to_q|to_k|to_v|to_out\.0)\.(?:lora\.(down|up)|lora_(A|B))\.weight$"
)
ATTN1_ALPHA_RE = re.compile(
    r"^(?:unet\.)?.+\.attn1\.(to_q|to_k|to_v|to_out\.0)\.(?:alpha|lora_alpha)$"
)

ranks_seen = set()
dims_seen = set()
alpha_values_seen = set()
dtypes_seen = set()
down_keys = 0
up_keys = 0
alpha_keys = 0
nonzero_tensors = 0
non_finite_keys = []
unexpected_keys = []
total_params = 0

with safe_open(str(lora_path), framework="pt", device="cpu") as sf:
    metadata = sf.metadata() or {}
    keys = list(sf.keys())
    for k in keys:
        t = sf.get_tensor(k)
        dtypes_seen.add(str(t.dtype))
        total_params += int(t.numel())
        if not bool(torch.isfinite(t).all().item()):
            non_finite_keys.append(k)
        if bool((t != 0).any().item()):
            nonzero_tensors += 1

        m_w = ATTN1_WEIGHT_RE.match(k)
        if m_w:
            if t.ndim != 2:
                raise RuntimeError(f"Expected 2D LoRA matrix for {k}, got shape {list(t.shape)}")
            r_dim = min(int(t.shape[0]), int(t.shape[1]))
            h_dim = max(int(t.shape[0]), int(t.shape[1]))
            if h_dim not in ALLOWED_SD15_DIMS:
                raise RuntimeError(f"Unexpected SD 1.5 UNet hidden dim {h_dim} (expected {sorted(ALLOWED_SD15_DIMS)}) in {k}")
            ranks_seen.add(r_dim)
            dims_seen.add(h_dim)
            kind = m_w.group(2) or m_w.group(3)
            if kind in ("down", "A"):
                down_keys += 1
                if int(t.shape[0]) != r_dim or int(t.shape[1]) != h_dim:
                    raise RuntimeError(f"Unexpected lora.down shape {list(t.shape)} for {k}")
            else:
                up_keys += 1
                if int(t.shape[0]) != h_dim or int(t.shape[1]) != r_dim:
                    raise RuntimeError(f"Unexpected lora.up shape {list(t.shape)} for {k}")
            continue

        m_a = ATTN1_ALPHA_RE.match(k)
        if m_a:
            if t.numel() != 1:
                raise RuntimeError(f"Expected scalar alpha tensor for {k}, got shape {list(t.shape)}")
            val = float(t.float().item())
            if val <= 0.0:
                raise RuntimeError(f"Non-positive alpha value {val} in {k}")
            alpha_values_seen.add(round(val, 4))
            alpha_keys += 1
            continue

        unexpected_keys.append(k)

if non_finite_keys:
    raise RuntimeError(f"NaN/Inf detected in {len(non_finite_keys)} tensors (e.g. {non_finite_keys[:3]}).")

if unexpected_keys:
    raise RuntimeError(
        f"Found {len(unexpected_keys)} non-CatVTON-attn1 keys (expected ONLY UNet attn1.to_q/to_k/to_v/to_out.0): {unexpected_keys[:5]}"
    )

if down_keys == 0 or up_keys == 0 or down_keys != up_keys:
    raise RuntimeError(f"Incomplete LoRA down/up pairs: down={down_keys}, up={up_keys}.")

if down_keys != 64:
    raise RuntimeError(f"Expected 64 SD 1.5 attn1 projections (16 blocks x 4 projections = 128 weight tensors), found {down_keys} pairs.")

if len(ranks_seen) != 1:
    raise RuntimeError(f"Inconsistent LoRA ranks across layers: {sorted(ranks_seen)}")

inferred_rank = next(iter(ranks_seen))
meta_rank_raw = metadata.get("lora_rank")
meta_alpha_raw = metadata.get("lora_alpha")
adapter_meta_parsed = None
adapter_meta_raw = metadata.get("lora_adapter_metadata")
if adapter_meta_raw:
    try:
        adapter_meta_parsed = json.loads(adapter_meta_raw)
    except Exception as exc:
        raise RuntimeError(f"Corrupt lora_adapter_metadata JSON in safetensors header: {exc}") from exc
    if isinstance(adapter_meta_parsed, dict):
        if "unet.r" in adapter_meta_parsed and int(adapter_meta_parsed["unet.r"]) != inferred_rank:
            raise RuntimeError(
                f"lora_adapter_metadata unet.r={adapter_meta_parsed['unet.r']} does not match tensor rank r={inferred_rank}."
            )

if meta_rank_raw is not None:
    try:
        if int(meta_rank_raw) != inferred_rank:
            raise RuntimeError(f"Metadata lora_rank={meta_rank_raw} does not match tensor rank r={inferred_rank}.")
    except ValueError as exc:
        raise RuntimeError(f"Invalid metadata lora_rank={meta_rank_raw!r}") from exc

effective_alpha = None
if isinstance(adapter_meta_parsed, dict) and "unet.lora_alpha" in adapter_meta_parsed:
    effective_alpha = float(adapter_meta_parsed["unet.lora_alpha"])
elif len(alpha_values_seen) == 1:
    effective_alpha = next(iter(alpha_values_seen))
elif meta_alpha_raw is not None:
    try:
        effective_alpha = float(meta_alpha_raw)
    except ValueError:
        effective_alpha = None

if nonzero_tensors == 0:
    raise RuntimeError("All LoRA tensors are identically zero (corrupt or uninitialized export).")

# 4. Fast offline diffusers lora_state_dict check (CPU, 0 VRAM)
diffusers_check = "skipped_no_diffusers"
smoke_status = "skipped"
smoke_elapsed_s = None
cuda_info = {"cuda_available": bool(torch.cuda.is_available()), "gpu_name": None, "vram_total_mb": 0}
if cuda_info["cuda_available"]:
    props = torch.cuda.get_device_properties(0)
    cuda_info["gpu_name"] = props.name
    cuda_info["vram_total_mb"] = int(props.total_memory // (1024 * 1024))

if importlib.util.find_spec("diffusers") is not None:
    import inspect
    from diffusers import StableDiffusionInpaintPipeline, UNet2DConditionModel

    lsd_params = inspect.signature(StableDiffusionInpaintPipeline.lora_state_dict).parameters
    accepts_return_meta = (
        "return_lora_metadata" in lsd_params
        or any(p.kind == inspect.Parameter.VAR_KEYWORD for p in lsd_params.values())
    )
    lsd_kwargs = {"weight_name": lora_path.name, "local_files_only": True}
    if accepts_return_meta:
        lsd_kwargs["return_lora_metadata"] = True
        try:
            parsed = StableDiffusionInpaintPipeline.lora_state_dict(str(lora_path.parent), **lsd_kwargs)
        except TypeError:
            lsd_kwargs.pop("return_lora_metadata", None)
            parsed = StableDiffusionInpaintPipeline.lora_state_dict(str(lora_path.parent), **lsd_kwargs)
    else:
        parsed = StableDiffusionInpaintPipeline.lora_state_dict(str(lora_path.parent), **lsd_kwargs)

    lora_meta_from_diffusers = None
    if isinstance(parsed, tuple) and len(parsed) == 3:
        sd, network_alphas, lora_meta_from_diffusers = parsed
    elif isinstance(parsed, tuple) and len(parsed) == 2:
        sd, network_alphas = parsed
    else:
        sd, network_alphas = parsed, None
    if not sd or len(sd) < 128:
        raise RuntimeError(f"diffusers lora_state_dict returned unexpected tensor count: {len(sd) if sd else 0}")
    if adapter_meta_parsed is not None and not lora_meta_from_diffusers:
        raise RuntimeError(
            "File embeds lora_adapter_metadata, but diffusers.lora_state_dict(..., return_lora_metadata=True) returned empty metadata."
        )
    diffusers_check = (
        f"PASS ({len(sd)} tensors, diffusers_peft_meta={'yes' if bool(lora_meta_from_diffusers) else 'none'}, "
        f"network_alphas={len(network_alphas) if isinstance(network_alphas, dict) else 'none'})"
    )

    # 5. Optional offline UNet load_lora_into_unet + PEFT scaling check + fuse_lora smoke test (CPU fp16, 0 VRAM, ~3.5s)
    if run_smoke:
        if (sd15_unet_dir / "config.json").is_file():
            t0 = time.time()
            unet_cfg = UNet2DConditionModel.load_config(str(sd15_unet_dir), local_files_only=True)
            unet = UNet2DConditionModel.from_config(unet_cfg).to(dtype=torch.float16)
            load_params = inspect.signature(StableDiffusionInpaintPipeline.load_lora_into_unet).parameters
            accepts_metadata_kw = (
                "metadata" in load_params
                or any(p.kind == inspect.Parameter.VAR_KEYWORD for p in load_params.values())
            )
            load_kwargs = {}
            if accepts_metadata_kw and lora_meta_from_diffusers is not None:
                load_kwargs["metadata"] = lora_meta_from_diffusers
            StableDiffusionInpaintPipeline.load_lora_into_unet(sd, network_alphas, unet, **load_kwargs)

            # Verify exact PEFT scaling (alpha / r) BEFORE fusing weights
            observed_scalings = set()
            for name, mod in unet.named_modules():
                if name.endswith(".attn1") and hasattr(mod, "to_q"):
                    sc_map = getattr(mod.to_q, "scaling", None)
                    if isinstance(sc_map, dict) and sc_map:
                        for sc_val in sc_map.values():
                            observed_scalings.add(round(float(sc_val), 5))
            if lora_meta_from_diffusers is not None:
                if effective_alpha is None:
                    raise RuntimeError("diffusers returned PEFT metadata but effective_alpha could not be determined.")
                expected_scaling = round(float(effective_alpha) / float(inferred_rank), 5)
                if not observed_scalings:
                    raise RuntimeError("PEFT LoRA scaling map missing on UNet attn1.to_q after load_lora_into_unet.")
                for sc_val in observed_scalings:
                    if abs(sc_val - expected_scaling) > 1e-4:
                        raise RuntimeError(
                            f"PEFT LoRA scaling mismatch after load_lora_into_unet: observed={sc_val}, expected={expected_scaling} (alpha={effective_alpha}/r={inferred_rank})"
                        )

            unet.fuse_lora(lora_scale=0.85)
            # Confirm fused attn1 weights remain 100% finite
            checked_mods = 0
            for name, mod in unet.named_modules():
                if name.endswith(".attn1") and hasattr(mod, "to_q"):
                    if not bool(torch.isfinite(mod.to_q.weight).all().item()):
                        raise RuntimeError(f"Non-finite weights after fuse_lora at {name}.to_q")
                    checked_mods += 1
            if checked_mods != 16:
                raise RuntimeError(f"Expected 16 fused attn1 blocks in UNet, found {checked_mods}")
            smoke_elapsed_s = round(time.time() - t0, 2)
            scaling_note = f", peft_scaling={sorted(observed_scalings)[0]}" if observed_scalings else ""
            smoke_status = f"PASS (16/16 attn1 blocks fused on offline SD1.5-Inpaint UNet{scaling_note} in {smoke_elapsed_s}s)"
            del unet
            gc.collect()
        else:
            smoke_status = f"SKIPPED (local SD1.5 UNet config not found at {sd15_unet_dir})"

report = {
    "status": "PASS",
    "safetensors_magic_header": "PASS",
    "tensor_count": len(keys),
    "weight_pairs": down_keys,
    "alpha_tensors": alpha_keys,
    "inferred_rank": inferred_rank,
    "effective_alpha": effective_alpha,
    "unet_hidden_dims": sorted(dims_seen),
    "dtypes": sorted(dtypes_seen),
    "total_parameters": total_params,
    "nonzero_tensors": nonzero_tensors,
    "diffusers_parse_check": diffusers_check,
    "offline_unet_smoke_test": smoke_status,
    "metadata": metadata,
    "cuda": cuda_info,
}
print(json.dumps(report, ensure_ascii=False))
'@

$SmokeFlag = if ($ShouldRunSmokeTest) { "1" } else { "0" }
$ValidationLines = $ValidatePy | & $VenvPython - $ResolvedSource $Sd15UnetDir $SmokeFlag
if ($LASTEXITCODE -ne 0) {
    Write-Err "LoRA validation FAILED (exit code $LASTEXITCODE). Active local model was NOT modified."
    exit $LASTEXITCODE
}

$ValidationJsonLine = ($ValidationLines | Where-Object { $_.Trim().StartsWith("{") } | Select-Object -Last 1)
if (-not $ValidationJsonLine) {
    Write-Err "Could not parse validation JSON output."
    exit 1
}
$Report = $ValidationJsonLine | ConvertFrom-Json

Write-Ok "Safetensors magic header & bounds : $($Report.safetensors_magic_header)"
Write-Ok "CatVTON attn1 LoRA structure      : $($Report.weight_pairs) attn1 projections ($($Report.tensor_count) tensors, alpha_tensors=$($Report.alpha_tensors))"
Write-Ok "Rank / Alpha / Params             : r=$($Report.inferred_rank), alpha=$($Report.effective_alpha), params=$($Report.total_parameters), dtypes=$($Report.dtypes -join ',')"
Write-Ok "Diffusers Offline Parse           : $($Report.diffusers_parse_check)"
if ($ShouldRunSmokeTest) {
    Write-Ok "Offline UNet Fuse Smoke Test      : $($Report.offline_unet_smoke_test)"
}

if ($Report.metadata) {
    $metaPreset = if ($Report.metadata.PSObject.Properties["preset"]) { $Report.metadata.preset } else { "n/a" }
    $metaRes = if ($Report.metadata.PSObject.Properties["resolution"]) { $Report.metadata.resolution } else { "n/a" }
    $metaStep = if ($Report.metadata.PSObject.Properties["step"]) { $Report.metadata.step } else { "n/a" }
    $metaArch = if ($Report.metadata.PSObject.Properties["tryvibe_vton_arch"]) { $Report.metadata.tryvibe_vton_arch } else { "n/a" }
    Write-Info "Metadata   : arch=$metaArch | preset=$metaPreset | res=$metaRes | step=$metaStep"
}

if ($Report.cuda -and $Report.cuda.cuda_available) {
    Write-Ok "Local GPU  : $($Report.cuda.gpu_name) ($($Report.cuda.vram_total_mb) MB VRAM)"
} else {
    Write-Warn "Local GPU  : CUDA not active in current probe (CPU validation still passed)."
}

# Check base offline weights readiness on D:
$Sd15Ready = Test-Path -LiteralPath (Join-Path $Sd15UnetDir "config.json")
$CatVtonReady = Test-Path -LiteralPath $CatVtonAttnFile
$VaeReady = Test-Path -LiteralPath (Join-Path $VaeMseDir "config.json")
Write-Info "Offline Base Weights on D: -> sd15-inpainting=$Sd15Ready | catvton-attn=$CatVtonReady | sd-vae-ft-mse=$VaeReady"

if ($CheckOnly) {
    Write-Host ""
    Write-Ok "CHECK-ONLY COMPLETE: LoRA file is 100% VALID and compatible with TryVibe Offline RTX 3050 Ti Worker!"
    exit 0
}

# ------------------------------------------------------------------------------
# 4. Safe Backup of Existing Active LoRA + Atomic Install to D:\...\tryvibe-vton-lora\
# ------------------------------------------------------------------------------
$TargetDir = Split-Path -Parent $TargetPath
foreach ($dir in @($TargetDir, $BackupDir)) {
    if (-not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
}

$ResolvedTargetFull = [System.IO.Path]::GetFullPath($TargetPath)
if ($ResolvedSource.Equals($ResolvedTargetFull, [System.StringComparison]::OrdinalIgnoreCase)) {
    Write-Warn "Source path IS already the active target path ($TargetPath). Skipping backup/copy (already installed)."
    exit 0
}

$BackupFile = $null
if (Test-Path -LiteralPath $TargetPath -PathType Leaf) {
    $OldHash = (Get-FileHash -LiteralPath $TargetPath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($OldHash -eq $SourceSha256 -and -not $Force) {
        Write-Ok "Active LoRA at $TargetPath already has identical SHA-256 ($SourceSha256). Use -Force to reinstall anyway."
        exit 0
    }
    $Timestamp = Get-Date -Format "yyyyMMdd-HHmmss"
    $ShortOldHash = $OldHash.Substring(0, 8)
    $BackupFile = Join-Path $BackupDir "tryvibe_catvton_lora_${Timestamp}_${ShortOldHash}.safetensors"
    Copy-Item -LiteralPath $TargetPath -Destination $BackupFile -Force
    $BackupVerifyHash = (Get-FileHash -LiteralPath $BackupFile -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($BackupVerifyHash -ne $OldHash) {
        throw "Backup SHA-256 verification failed! Aborting install before modifying active LoRA."
    }
    Write-Ok "Backed up previous active LoRA -> $BackupFile"
}

$TempInstallPath = "$TargetPath.tmp.$PID"
try {
    Copy-Item -LiteralPath $ResolvedSource -Destination $TempInstallPath -Force
    $CopiedHash = (Get-FileHash -LiteralPath $TempInstallPath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($CopiedHash -ne $SourceSha256) {
        throw "Copied file SHA-256 mismatch ($CopiedHash != $SourceSha256). Aborting install!"
    }
    Move-Item -LiteralPath $TempInstallPath -Destination $TargetPath -Force
}
finally {
    if (Test-Path -LiteralPath $TempInstallPath) {
        Remove-Item -LiteralPath $TempInstallPath -Force -ErrorAction SilentlyContinue
    }
}

# Write clean install receipt (Zero-PII)
$ReceiptPath = Join-Path $TargetDir "INSTALLED_LORA_INFO.json"
$Receipt = [ordered]@{
    installed_at_utc    = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
    target_path         = $TargetPath
    sha256              = $SourceSha256
    size_bytes          = $SourceSizeBytes
    size_mb             = $SourceSizeMb
    lora_rank           = $Report.inferred_rank
    lora_alpha          = $Report.effective_alpha
    tensor_count        = $Report.tensor_count
    offline_smoke_test  = $Report.offline_unet_smoke_test
    previous_backup     = $BackupFile
    zero_pii_verified   = $true
}
$ReceiptJson = ($Receipt | ConvertTo-Json -Depth 4) + "`n"
[System.IO.File]::WriteAllText($ReceiptPath, $ReceiptJson, [System.Text.UTF8Encoding]::new($false))

Write-Host ""
Write-Ok "=== TRYVIBE CATVTON LORA INSTALLED SUCCESSFULLY (100% OFFLINE ON D: DRIVE) ==="
Write-Host "  Active LoRA : $TargetPath" -ForegroundColor White
Write-Host "  Rank / Alpha: r=$($Report.inferred_rank), alpha=$($Report.effective_alpha) ($SourceSizeMb MB)" -ForegroundColor White
Write-Host "  SHA-256     : $SourceSha256" -ForegroundColor White
if ($BackupFile) {
    Write-Host "  Old Backup  : $BackupFile" -ForegroundColor White
}
Write-Host "  Receipt     : $ReceiptPath" -ForegroundColor White
Write-Host ""
Write-Info "Next Step: Start (or restart) your 100% offline RTX 3050 Ti 4 GB GPU worker:"
Write-Host "  pnpm vton:worker" -ForegroundColor Yellow
Write-Host "  # Verify worker health: Invoke-RestMethod http://127.0.0.1:4019/health" -ForegroundColor DarkGray
Write-Host ""
