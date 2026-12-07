<#
.SYNOPSIS
  TryVibe 0 VND Open-Source ONNX Enhancers Installer (Depth-Anything-V2-Small + SPAN-2x)

.DESCRIPTION
  1-click idempotent Windows PowerShell installer that downloads and verifies two genuine
  Apache-2.0 open-source CPU ONNX models directly onto D: drive (ZERO bytes written to C:):
    1. Depth-Anything-V2-Small ONNX (~94.5 MB, Apache-2.0, onnx-community/depth-anything-v2-small)
       -> D:\github\TryVibe\.project-data\ai-models\depth-anything-v2\depth_anything_v2_vits.onnx
    2. SPAN-2x-ch48 Super-Resolution ONNX (~1.58 MB, Apache-2.0, hongyuanyu/SPAN via HuggingFace)
       -> D:\github\TryVibe\.project-data\ai-models\upscaler\span_2x.onnx

  Never modifies `tryvibe_catvton_lora.safetensors`, `.project-data\backups\`, PostgreSQL,
  MinIO, Redis, or `.env`. Verifies SHA-256 checksums and runs an automated `onnxruntime`
  CPU inference + WorkerReadinessSnapshot smoke check for both models.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts/install-vton-enhancers.ps1
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts/install-vton-enhancers.ps1 -CheckOnly
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts/install-vton-enhancers.ps1 -Force
#>

[CmdletBinding()]
param(
    [switch]$Force,
    [switch]$CheckOnly,
    [switch]$SkipSmokeTest,
    [switch]$Help
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

# ------------------------------------------------------------------------------
# 1. Strict D:-Drive Isolation (ZERO bytes written to C: drive)
# ------------------------------------------------------------------------------
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$ProjectDataDir = Join-Path $RepoRoot ".project-data"
$TmpDir = Join-Path $ProjectDataDir "tmp"
$ModelsDir = Join-Path $ProjectDataDir "ai-models"
$HfHomeDir = Join-Path $ModelsDir "huggingface"
$TorchCacheDir = Join-Path $ModelsDir "torch"
$XdgCacheDir = Join-Path $ModelsDir "cache"
$VenvPython = Join-Path $ProjectDataDir "vton-worker-venv\Scripts\python.exe"
$WorkerRoot = Join-Path $RepoRoot "services\ai-tryon-worker"

function Write-Info([string]$Msg) { Write-Host "[TryVibe ONNX Enhancers] $Msg" -ForegroundColor Cyan }
function Write-Ok([string]$Msg)   { Write-Host "[OK] $Msg" -ForegroundColor Green }
function Write-Warn([string]$Msg) { Write-Host "[WARN] $Msg" -ForegroundColor Yellow }
function Write-Err([string]$Msg)  { Write-Host "[ERROR] $Msg" -ForegroundColor Red }

function Assert-DDriveSafePath([string]$CandidatePath, [string]$Label) {
    $full = [System.IO.Path]::GetFullPath($CandidatePath)
    $repoDrive = ([System.IO.Path]::GetPathRoot($RepoRoot)).TrimEnd("\").ToUpperInvariant()
    $targetDrive = ([System.IO.Path]::GetPathRoot($full)).TrimEnd("\").ToUpperInvariant()
    if ($repoDrive -and $repoDrive -ne "C:" -and $targetDrive -eq "C:") {
        throw "DISK HYGIENE GUARD: Refusing $Label on C: drive ($full). Must remain on $repoDrive under $ProjectDataDir."
    }
    return $full
}

$TmpDir = Assert-DDriveSafePath -CandidatePath $TmpDir -Label "TmpDir"
$ModelsDir = Assert-DDriveSafePath -CandidatePath $ModelsDir -Label "ModelsDir"
$HfHomeDir = Assert-DDriveSafePath -CandidatePath $HfHomeDir -Label "HfHomeDir"

foreach ($dir in @($ProjectDataDir, $TmpDir, $ModelsDir, $HfHomeDir, (Join-Path $HfHomeDir "hub"), $TorchCacheDir, $XdgCacheDir)) {
    if (-not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
}

$env:TEMP = $TmpDir
$env:TMP = $TmpDir
$env:TMPDIR = $TmpDir
$env:HF_HOME = $HfHomeDir
$env:HUGGINGFACE_HUB_CACHE = Join-Path $HfHomeDir "hub"
$env:TORCH_HOME = $TorchCacheDir
$env:XDG_CACHE_HOME = $XdgCacheDir
$env:PYTHONDONTWRITEBYTECODE = "1"

# ------------------------------------------------------------------------------
# 2. Model Manifest (100% Open-Source Apache-2.0, Public Ungated URLs, 0 VND)
# ------------------------------------------------------------------------------
$ModelSpecs = @(
    [ordered]@{
        Id             = "depth_anything_v2_small"
        DisplayName    = "Depth-Anything-V2-Small ONNX (Apache-2.0)"
        License        = "Apache-2.0"
        SourceRepo     = "onnx-community/depth-anything-v2-small"
        Url            = "https://huggingface.co/onnx-community/depth-anything-v2-small/resolve/main/onnx/model.onnx"
        TargetPath     = (Assert-DDriveSafePath -CandidatePath (Join-Path $ModelsDir "depth-anything-v2\depth_anything_v2_vits.onnx") -Label "DepthOnnxPath")
        ExpectedSha256 = "afb6a5c28f3b6bf1618c6e43f02073ef9dfdc70e937502d51603e57b0a1df10c"
        MinBytes       = 50000000
    },
    [ordered]@{
        Id             = "span_2x_ch48"
        DisplayName    = "SPAN-2x-ch48 Super-Resolution ONNX (Apache-2.0)"
        License        = "Apache-2.0"
        SourceRepo     = "notaneimu/onnx-image-models (hongyuanyu/SPAN)"
        Url            = "https://huggingface.co/notaneimu/onnx-image-models/resolve/main/2x-spanx2-ch48.onnx"
        TargetPath     = (Assert-DDriveSafePath -CandidatePath (Join-Path $ModelsDir "upscaler\span_2x.onnx") -Label "UpscalerOnnxPath")
        ExpectedSha256 = "7856a5386629b8e46cbf8a75b3446ed1ba20338c91d92d2ec961b0414b8d2d3a"
        MinBytes       = 1000000
    }
)

if ($Help) {
    Write-Host ""
    Write-Host "TryVibe 0 VND Open-Source ONNX Enhancers Installer" -ForegroundColor Yellow
    Write-Host "==================================================" -ForegroundColor Yellow
    Write-Host "Usage:"
    Write-Host "  powershell -ExecutionPolicy Bypass -File scripts/install-vton-enhancers.ps1"
    Write-Host "  powershell -ExecutionPolicy Bypass -File scripts/install-vton-enhancers.ps1 -CheckOnly"
    Write-Host "  powershell -ExecutionPolicy Bypass -File scripts/install-vton-enhancers.ps1 -Force"
    Write-Host "  powershell -ExecutionPolicy Bypass -File scripts/install-vton-enhancers.ps1 -SkipSmokeTest"
    Write-Host ""
    Write-Host "Installed Assets (strictly on D: drive):"
    foreach ($m in $ModelSpecs) {
        Write-Host ("  - {0}: {1}" -f $m.DisplayName, $m.TargetPath)
    }
    Write-Host ""
    exit 0
}

function Get-LowerSha256([string]$FilePath) {
    return (Get-FileHash -LiteralPath $FilePath -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Invoke-AtomicDownload([string]$Url, [string]$DestPath) {
    $parent = Split-Path -Parent $DestPath
    if (-not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    $partPath = "$DestPath.part"
    if (Test-Path -LiteralPath $partPath) {
        Remove-Item -LiteralPath $partPath -Force -ErrorAction SilentlyContinue
    }

    if (Test-Path -LiteralPath $VenvPython) {
        $dlScript = @'
import os, sys, time, urllib.request
url, part_path = sys.argv[1], sys.argv[2]
t0 = time.perf_counter()
req = urllib.request.Request(url, headers={"User-Agent": "TryVibe-ONNX-Enhancers-Installer/1.0"})
total = 0
with urllib.request.urlopen(req, timeout=300) as resp, open(part_path, "wb") as out:
    while True:
        chunk = resp.read(1024 * 1024)
        if not chunk:
            break
        out.write(chunk)
        total += len(chunk)
dt = max(0.01, time.perf_counter() - t0)
print(f"Downloaded {total / (1024*1024):.2f} MB in {dt:.1f}s ({(total / (1024*1024)) / dt:.1f} MB/s)")
'@
        $dlOut = $dlScript | & $VenvPython - $Url $partPath
        if ($LASTEXITCODE -ne 0) {
            Remove-Item -LiteralPath $partPath -Force -ErrorAction SilentlyContinue
            throw "Python streaming download failed for $Url (exit=$LASTEXITCODE)"
        }
        foreach ($line in $dlOut) { Write-Info $line }
    } else {
        Write-Info "Worker venv python not found; downloading via PowerShell WebClient..."
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        $wc = New-Object System.Net.WebClient
        $wc.Headers.Add("User-Agent", "TryVibe-ONNX-Enhancers-Installer/1.0")
        try {
            $wc.DownloadFile($Url, $partPath)
        } finally {
            $wc.Dispose()
        }
    }

    Move-Item -LiteralPath $partPath -Destination $DestPath -Force
}

# ------------------------------------------------------------------------------
# 3. Verify / Download Both ONNX Models Idempotently with SHA-256 Reporting
# ------------------------------------------------------------------------------
Write-Info "D: Drive Isolation Active -> TEMP=$env:TEMP | HF_HOME=$env:HF_HOME"
$allOk = $true

foreach ($spec in $ModelSpecs) {
    $target = [string]$spec.TargetPath
    $expectedHash = ([string]$spec.ExpectedSha256).ToLowerInvariant()
    $exists = Test-Path -LiteralPath $target

    if ($CheckOnly) {
        if (-not $exists) {
            Write-Err ("MISSING: {0} -> {1}" -f $spec.DisplayName, $target)
            $allOk = $false
            continue
        }
        $sizeBytes = (Get-Item -LiteralPath $target).Length
        $sizeMb = [math]::Round($sizeBytes / 1MB, 2)
        $actualHash = Get-LowerSha256 -FilePath $target
        if ($sizeBytes -lt [int64]$spec.MinBytes) {
            Write-Err ("TOO SMALL ({0} MB): {1}" -f $sizeMb, $target)
            $allOk = $false
            continue
        }
        if ($actualHash -ne $expectedHash) {
            Write-Warn ("CHECKSUM DIFFERS for {0}: actual={1} expected={2}" -f $spec.Id, $actualHash, $expectedHash)
        } else {
            Write-Ok ("{0} | {1} MB | sha256={2}" -f $spec.DisplayName, $sizeMb, $actualHash)
        }
        continue
    }

    $needDownload = $Force -or (-not $exists)
    if ($exists -and (-not $Force)) {
        $sizeBytes = (Get-Item -LiteralPath $target).Length
        $actualHash = Get-LowerSha256 -FilePath $target
        if ($sizeBytes -ge [int64]$spec.MinBytes -and $actualHash -eq $expectedHash) {
            $sizeMb = [math]::Round($sizeBytes / 1MB, 2)
            Write-Ok ("Already installed & verified: {0} ({1} MB, sha256={2})" -f $spec.DisplayName, $sizeMb, $actualHash)
            $needDownload = $false
        } else {
            Write-Warn ("Existing file failed size/checksum validation ({0}); re-downloading cleanly..." -f $target)
            $needDownload = $true
        }
    }

    if ($needDownload) {
        Write-Info ("Downloading {0} from {1}..." -f $spec.DisplayName, $spec.Url)
        Invoke-AtomicDownload -Url $spec.Url -DestPath $target
        $sizeBytes = (Get-Item -LiteralPath $target).Length
        $sizeMb = [math]::Round($sizeBytes / 1MB, 2)
        $actualHash = Get-LowerSha256 -FilePath $target
        if ($sizeBytes -lt [int64]$spec.MinBytes) {
            throw "Downloaded file too small ($sizeBytes bytes): $target"
        }
        if ($actualHash -ne $expectedHash) {
            throw "SHA-256 mismatch for $($spec.Id)! actual=$actualHash expected=$expectedHash"
        }
        Write-Ok ("Installed {0} -> {1} ({2} MB, sha256={3})" -f $spec.DisplayName, $target, $sizeMb, $actualHash)
    }
}

if (-not $allOk) {
    Write-Err "One or more required ONNX enhancer models are missing. Run without -CheckOnly to install."
    exit 1
}

# ------------------------------------------------------------------------------
# 4. Automated ONNX Runtime CPU Inference & Readiness Smoke Check
# ------------------------------------------------------------------------------
if (-not $SkipSmokeTest) {
    if (-not (Test-Path -LiteralPath $VenvPython)) {
        Write-Err "Worker Python venv not found at $VenvPython. Run scripts/setup-local-vton-worker.ps1 -Install first."
        exit 1
    }

    Write-Info "Running automated onnxruntime CPU inference smoke check for both models..."
    $depthPath = [string]$ModelSpecs[0].TargetPath
    $upscalerPath = [string]$ModelSpecs[1].TargetPath

    $smokeScript = @'
import json, os, sys, time
from pathlib import Path
import numpy as np
import onnxruntime as ort

worker_root, depth_path, upscaler_path = sys.argv[1], sys.argv[2], sys.argv[3]
if worker_root not in sys.path:
    sys.path.insert(0, worker_root)

opts = ort.SessionOptions()
opts.intra_op_num_threads = min(6, max(2, os.cpu_count() or 4))
opts.inter_op_num_threads = 1
opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL

# 1) Smoke test Depth-Anything-V2-Small ONNX (dynamic multiple-of-14 input 392x294)
t0 = time.perf_counter()
d_sess = ort.InferenceSession(depth_path, sess_options=opts, providers=["CPUExecutionProvider"])
d_in = d_sess.get_inputs()[0]
d_out_meta = d_sess.get_outputs()[0]
d_dtype = np.float16 if "float16" in str(d_in.type).lower() else np.float32
d_tensor = np.zeros((1, 3, 392, 294), dtype=d_dtype)
d_pred = np.asarray(d_sess.run(None, {d_in.name: d_tensor})[0], dtype=np.float32)
d_ms = int(round((time.perf_counter() - t0) * 1000))
assert d_pred.ndim in (3, 4) and d_pred.shape[-2:] == (392, 294), f"Unexpected depth shape: {d_pred.shape}"
assert bool(np.isfinite(d_pred).all()), "Depth ONNX emitted non-finite values"

# 2) Smoke test SPAN-2x ONNX (64x64 -> 128x128 RGB [0,1])
t1 = time.perf_counter()
u_sess = ort.InferenceSession(upscaler_path, sess_options=opts, providers=["CPUExecutionProvider"])
u_in = u_sess.get_inputs()[0]
u_out_meta = u_sess.get_outputs()[0]
u_dtype = np.float16 if "float16" in str(u_in.type).lower() else np.float32
u_tensor = np.full((1, 3, 64, 64), 0.5, dtype=u_dtype)
u_pred = np.asarray(u_sess.run(None, {u_in.name: u_tensor})[0], dtype=np.float32)
u_ms = int(round((time.perf_counter() - t1) * 1000))
assert u_pred.shape == (1, 3, 128, 128), f"Unexpected SPAN-2x shape: {u_pred.shape}"
assert bool(np.isfinite(u_pred).all()), "SPAN-2x ONNX emitted non-finite values"
assert float(u_pred.min()) >= -0.25 and float(u_pred.max()) <= 1.25, f"Unexpected SPAN-2x range: [{u_pred.min()}, {u_pred.max()}]"

# 3) Verify WorkerReadinessSnapshot reports both active ONNX backends
from app.catvton_engine import CatVtonLocal4GbEngine
from app.config import WorkerSettings

settings = WorkerSettings(_env_file=None)
snap = CatVtonLocal4GbEngine(settings=settings).inspect_readiness().to_health_dict()
assert snap["upscalerBackend"] == "span2x_onnx", f"Expected span2x_onnx, got {snap['upscalerBackend']}"
assert snap["depthBackend"] == "depth_anything_v2_onnx", f"Expected depth_anything_v2_onnx, got {snap['depthBackend']}"

print(json.dumps({
    "ok": True,
    "ortVersion": ort.__version__,
    "depth": {
        "input": {"name": d_in.name, "shape": [str(x) for x in d_in.shape], "type": d_in.type},
        "output": {"name": d_out_meta.name, "shape": [str(x) for x in d_out_meta.shape], "type": d_out_meta.type},
        "smokeOutShape": list(d_pred.shape),
        "smokeLatencyMs": d_ms,
    },
    "upscaler": {
        "input": {"name": u_in.name, "shape": [str(x) for x in u_in.shape], "type": u_in.type},
        "output": {"name": u_out_meta.name, "shape": [str(x) for x in u_out_meta.shape], "type": u_out_meta.type},
        "smokeOutShape": list(u_pred.shape),
        "smokeLatencyMs": u_ms,
    },
    "readiness": {
        "upscalerBackend": snap["upscalerBackend"],
        "depthBackend": snap["depthBackend"],
        "motionReelReady": snap["motionReelReady"],
    },
}, indent=2))
'@
    $smokeJson = ($smokeScript | & $VenvPython - $WorkerRoot $depthPath $upscalerPath) -join "`n"
    if ($LASTEXITCODE -ne 0) {
        Write-Err "ONNX Runtime inference smoke check FAILED (exit=$LASTEXITCODE)."
        exit 1
    }
    Write-Host $smokeJson
    Write-Ok "Both ONNX models passed CPU inference + WorkerReadinessSnapshot verification!"
}

Write-Ok "TryVibe 0 VND ONNX Enhancers ready on D: drive."
exit 0
