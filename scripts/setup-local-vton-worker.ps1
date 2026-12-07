<#
.SYNOPSIS
  TryVibe Self-Hosted Local VTON GPU Worker Setup & Launcher (RTX 3050 Ti 4 GB VRAM)

.DESCRIPTION
  Idempotent Windows PowerShell helper for `services/ai-tryon-worker` (port 4019).
  Enforces 100% D:-drive isolation under `<repo>\.project-data\` for venv, pip/uv caches,
  HuggingFace cache, PyTorch cache, model weights, and TEMP/TMP (ZERO bytes on C:).
  Never modifies or resets PostgreSQL, MinIO, or Redis data.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts/setup-local-vton-worker.ps1 -CheckGpu
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts/setup-local-vton-worker.ps1 -Install
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts/setup-local-vton-worker.ps1 -Run
#>

[CmdletBinding()]
param(
    [switch]$Install,
    [switch]$CheckGpu,
    [switch]$Run,
    [ValidateSet("cu124", "cu121")]
    [string]$CudaIndex = "cu124",
    [switch]$AllowHubDownload,
    [switch]$Help
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

# ------------------------------------------------------------------------------
# 1. Resolve Repo Paths & Strictly Isolate ALL Caches/Temp/Venv onto D: Drive
# ------------------------------------------------------------------------------
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$WorkerDir = Join-Path $RepoRoot "services\ai-tryon-worker"
$ProjectDataDir = Join-Path $RepoRoot ".project-data"

$VenvDir = Join-Path $ProjectDataDir "vton-worker-venv"
$VenvPython = Join-Path $VenvDir "Scripts\python.exe"
$UvCacheDir = Join-Path $ProjectDataDir "uv-cache"
$UvPythonDir = Join-Path $ProjectDataDir "uv-python"
$PipCacheDir = Join-Path $ProjectDataDir "pip-cache"
$HfHomeDir = Join-Path $ProjectDataDir "hf-home"
$TmpDir = Join-Path $ProjectDataDir "tmp"
$ModelsDir = Join-Path $ProjectDataDir "ai-models"
$TorchCacheDir = Join-Path $ModelsDir "torch"
$LoraDir = Join-Path $ModelsDir "tryvibe-vton-lora"
$SegformerDir = Join-Path $ModelsDir "segformer-clothes"
$Sd15Dir = Join-Path $ModelsDir "sd15-inpainting"
$CatVtonDir = Join-Path $ModelsDir "catvton-attn"
$XdgCacheDir = Join-Path $ModelsDir "cache"
$MplConfigDir = Join-Path $TmpDir "mpl"

function Write-Info([string]$Msg) { Write-Host "[TryVibe VTON] $Msg" -ForegroundColor Cyan }
function Write-Ok([string]$Msg)   { Write-Host "[OK] $Msg" -ForegroundColor Green }
function Write-Warn([string]$Msg) { Write-Host "[WARN] $Msg" -ForegroundColor Yellow }
function Write-Err([string]$Msg)  { Write-Host "[ERROR] $Msg" -ForegroundColor Red }

function Initialize-DDriveIsolation {
    $dirs = @(
        $ProjectDataDir,
        $UvCacheDir,
        $UvPythonDir,
        $PipCacheDir,
        $HfHomeDir,
        (Join-Path $HfHomeDir "hub"),
        $TmpDir,
        $ModelsDir,
        $TorchCacheDir,
        $LoraDir,
        $SegformerDir,
        $Sd15Dir,
        $CatVtonDir,
        $XdgCacheDir,
        $MplConfigDir
    )
    foreach ($d in $dirs) {
        if (-not (Test-Path -LiteralPath $d)) {
            New-Item -ItemType Directory -Path $d -Force | Out-Null
        }
    }

    # Force 100% of temp, pip, uv, HF, PyTorch, and matplotlib caches onto D:\github\TryVibe\.project-data\
    $env:TEMP = $TmpDir
    $env:TMP = $TmpDir
    $env:TMPDIR = $TmpDir
    $env:UV_CACHE_DIR = $UvCacheDir
    $env:UV_PYTHON_INSTALL_DIR = $UvPythonDir
    $env:PIP_CACHE_DIR = $PipCacheDir
    $env:HF_HOME = $HfHomeDir
    $env:HUGGINGFACE_HUB_CACHE = Join-Path $HfHomeDir "hub"
    $env:TORCH_HOME = $TorchCacheDir
    $env:XDG_CACHE_HOME = $XdgCacheDir
    $env:MPLCONFIGDIR = $MplConfigDir
    # Prevent CUDA allocator fragmentation on 4 GB VRAM GPUs (RTX 3050 Ti)
    $env:PYTORCH_CUDA_ALLOC_CONF = "expandable_segments:True,max_split_size_mb:64"
}

function Import-RootDotEnv {
    param([string]$EnvPath)
    if (-not (Test-Path -LiteralPath $EnvPath)) {
        Write-Warn "Root .env not found at $EnvPath; using defaults."
        return
    }
    $lines = Get-Content -LiteralPath $EnvPath -Encoding UTF8
    foreach ($rawLine in $lines) {
        $line = $rawLine.Trim()
        if ([string]::IsNullOrWhiteSpace($line) -or $line.StartsWith("#")) {
            continue
        }
        $eqIdx = $line.IndexOf("=")
        if ($eqIdx -lt 1) {
            continue
        }
        $key = $line.Substring(0, $eqIdx).Trim()
        $val = $line.Substring($eqIdx + 1).Trim()
        if (($val.StartsWith('"') -and $val.EndsWith('"')) -or ($val.StartsWith("'") -and $val.EndsWith("'"))) {
            if ($val.Length -ge 2) {
                $val = $val.Substring(1, $val.Length - 2)
            }
        }
        # Never let .env override our strict D:-drive TEMP/TMP/cache isolation
        if ($key -in @("TEMP", "TMP", "TMPDIR", "UV_CACHE_DIR", "PIP_CACHE_DIR", "HF_HOME", "TORCH_HOME")) {
            continue
        }
        [System.Environment]::SetEnvironmentVariable($key, $val, "Process")
    }
}

function Resolve-UvExecutable {
    $cmd = Get-Command uv -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source -and (Test-Path -LiteralPath $cmd.Source)) {
        return $cmd.Source
    }
    $candidates = @(
        (Join-Path $env:USERPROFILE ".local\bin\uv.exe"),
        (Join-Path $env:USERPROFILE ".cargo\bin\uv.exe")
    )
    foreach ($pyBase in @((Join-Path $env:APPDATA "Python"), (Join-Path $env:LOCALAPPDATA "Programs\Python"))) {
        if (Test-Path -LiteralPath $pyBase) {
            Get-ChildItem -LiteralPath $pyBase -Directory -ErrorAction SilentlyContinue | ForEach-Object {
                $candidates += (Join-Path $_.FullName "Scripts\uv.exe")
            }
        }
    }
    foreach ($c in $candidates) {
        if (Test-Path -LiteralPath $c) {
            return $c
        }
    }
    return $null
}

function Resolve-Python312Executable {
    # 1. Reuse the exact Python 3.12 base interpreter already provisioned for services/ai-tryon/.venv
    $tryonCfg = Join-Path $RepoRoot "services\ai-tryon\.venv\pyvenv.cfg"
    if (Test-Path -LiteralPath $tryonCfg) {
        foreach ($line in (Get-Content -LiteralPath $tryonCfg -ErrorAction SilentlyContinue)) {
            if ($line -match "^\s*home\s*=\s*(.+)$") {
                $homeDir = $Matches[1].Trim()
                $candidate = Join-Path $homeDir "python.exe"
                if (Test-Path -LiteralPath $candidate) {
                    return $candidate
                }
            }
        }
    }

    # 2. Check uv-managed CPython 3.12 / 3.11 installations
    foreach ($uvRoot in @($UvPythonDir, (Join-Path $env:APPDATA "uv\python"))) {
        if (Test-Path -LiteralPath $uvRoot) {
            $match = Get-ChildItem -LiteralPath $uvRoot -Directory -ErrorAction SilentlyContinue |
                Where-Object { $_.Name -match "cpython-3\.(12|11)" } |
                Sort-Object Name -Descending |
                Select-Object -First 1
            if ($match) {
                $exe = Join-Path $match.FullName "python.exe"
                if (Test-Path -LiteralPath $exe) {
                    return $exe
                }
            }
        }
    }

    # 3. Check Windows Python Launcher (py -3.12 or py -3.11)
    $pyLauncher = Get-Command py -ErrorAction SilentlyContinue
    if ($pyLauncher) {
        foreach ($ver in @("-3.12", "-3.11")) {
            try {
                $resolved = & py $ver -c "import sys; print(sys.executable)" 2>$null
                if ($LASTEXITCODE -eq 0 -and $resolved -and (Test-Path -LiteralPath $resolved.Trim())) {
                    return $resolved.Trim()
                }
            } catch {
                # continue fallback
            }
        }
    }

    # 4. Fallback to python on PATH (ignore Windows Store stub)
    $pyCmd = Get-Command python -ErrorAction SilentlyContinue
    if ($pyCmd -and $pyCmd.Source -and ($pyCmd.Source -notmatch "WindowsApps\\python\.exe$")) {
        return $pyCmd.Source
    }

    return $null
}

function Show-Usage {
    Write-Host ""
    Write-Host "TryVibe Self-Hosted Local VTON GPU Worker (RTX 3050 Ti 4 GB VRAM)" -ForegroundColor Yellow
    Write-Host "=================================================================" -ForegroundColor Yellow
    Write-Host "Usage:"
    Write-Host "  powershell -ExecutionPolicy Bypass -File scripts/setup-local-vton-worker.ps1 -CheckGpu"
    Write-Host "  powershell -ExecutionPolicy Bypass -File scripts/setup-local-vton-worker.ps1 -Install [-CudaIndex cu124|cu121]"
    Write-Host "  powershell -ExecutionPolicy Bypass -File scripts/setup-local-vton-worker.ps1 -Run"
    Write-Host "  pnpm vton:worker"
    Write-Host ""
    Write-Host "D: Drive Storage Layout (ZERO bytes written to C:):"
    Write-Host "  Venv   : $VenvDir"
    Write-Host "  Models : $ModelsDir"
    Write-Host "  HF     : $HfHomeDir"
    Write-Host "  Caches : $UvCacheDir | $PipCacheDir | $TmpDir"
    Write-Host ""
}

function Invoke-CheckGpu {
    Write-Info "Checking GPU hardware, D: drive isolation, venv, and local model artifacts..."
    Write-Host "  Repo Root  : $RepoRoot"
    Write-Host "  Venv Dir   : $VenvDir"
    Write-Host "  Models Dir : $ModelsDir"
    Write-Host "  TEMP / TMP : $env:TEMP"
    Write-Host "  HF_HOME    : $env:HF_HOME"
    Write-Host "  PIP_CACHE  : $env:PIP_CACHE_DIR"
    Write-Host "  UV_CACHE   : $env:UV_CACHE_DIR"

    $driveLetter = (Split-Path -Qualifier $RepoRoot).TrimEnd(":")
    $psDrive = Get-PSDrive -Name $driveLetter -ErrorAction SilentlyContinue
    if ($psDrive) {
        $freeGb = [math]::Round($psDrive.Free / 1GB, 2)
        Write-Ok "Drive ${driveLetter}: has $freeGb GB free."
    }

    $nvidiaSmi = Get-Command nvidia-smi -ErrorAction SilentlyContinue
    if ($nvidiaSmi) {
        $gpuLine = & nvidia-smi --query-gpu=name,driver_version,memory.total,memory.free --format=csv,noheader 2>$null
        if ($LASTEXITCODE -eq 0 -and $gpuLine) {
            Write-Ok "NVIDIA GPU detected: $gpuLine"
        } else {
            Write-Warn "nvidia-smi returned no GPU info."
        }
    } else {
        Write-Warn "nvidia-smi not found on PATH. Ensure NVIDIA GPU drivers are installed."
    }

    if (Test-Path -LiteralPath $VenvPython) {
        Write-Ok "Isolated worker venv found: $VenvPython"
        $probeScript = @'
import importlib.util, json, sys
out = {
    'python': sys.version.split()[0],
    'torch': None,
    'cuda_available': False,
    'gpu_name': None,
    'vram_total_mb': 0,
    'packages': {},
}
for pkg in ('diffusers', 'peft', 'accelerate', 'transformers', 'onnxruntime', 'fastapi', 'uvicorn'):
    out['packages'][pkg] = importlib.util.find_spec(pkg) is not None
if importlib.util.find_spec('torch') is not None:
    import torch
    out['torch'] = torch.__version__
    out['cuda_available'] = bool(torch.cuda.is_available())
    if out['cuda_available']:
        props = torch.cuda.get_device_properties(0)
        out['gpu_name'] = props.name
        out['vram_total_mb'] = int(props.total_memory // (1024 * 1024))
print(json.dumps(out))
'@
        $probeJson = ($probeScript | & $VenvPython - 2>$null) -join "`n"
        if ($LASTEXITCODE -eq 0 -and $probeJson) {
            $probe = $probeJson | ConvertFrom-Json
            Write-Info "Python $($probe.python) | PyTorch: $($probe.torch) | CUDA: $($probe.cuda_available)"
            if ($probe.cuda_available) {
                Write-Ok "CUDA Ready -> $($probe.gpu_name) ($($probe.vram_total_mb) MB VRAM)"
            } else {
                Write-Warn "PyTorch CUDA is NOT active in vton-worker-venv. Run with -Install to install CUDA wheels."
            }
            $missingPkgs = @()
            foreach ($prop in $probe.packages.PSObject.Properties) {
                if (-not $prop.Value) { $missingPkgs += $prop.Name }
            }
            if ($missingPkgs.Count -eq 0) {
                Write-Ok "All required AI worker packages installed (diffusers, peft, accelerate, transformers, onnxruntime, fastapi, uvicorn)."
            } else {
                Write-Warn "Missing packages in worker venv: $($missingPkgs -join ', '). Run with -Install."
            }
        }
    } else {
        Write-Warn "Worker venv not created yet at $VenvDir."
        Write-Info "Run: powershell -ExecutionPolicy Bypass -File scripts/setup-local-vton-worker.ps1 -Install"
    }

    $loraPath = if ($env:LOCAL_VTON_LORA_PATH) { $env:LOCAL_VTON_LORA_PATH } else { Join-Path $LoraDir "tryvibe_catvton_lora.safetensors" }
    $segB2Path = Join-Path $SegformerDir "segformer_b2_clothes.onnx"
    $segB0Path = Join-Path $SegformerDir "segformer_b0_clothes.onnx"
    $segPath = if ($env:LOCAL_VTON_SEGFORMER_ONNX) {
        $env:LOCAL_VTON_SEGFORMER_ONNX
    } elseif (Test-Path -LiteralPath $segB2Path) {
        $segB2Path
    } elseif (Test-Path -LiteralPath $segB0Path) {
        $segB0Path
    } else {
        $segB2Path
    }

    Write-Info "Local Model Artifact Status (100% Offline Paths on D:):"
    if (Test-Path -LiteralPath (Join-Path $Sd15Dir "model_index.json")) {
        Write-Ok "SD 1.5 Inpainting base weights ready: $Sd15Dir"
    } else {
        Write-Warn "SD 1.5 Inpainting base weights not placed yet: $Sd15Dir"
    }
    $vaeMseDir = Join-Path $ModelsDir "sd-vae-ft-mse"
    if (Test-Path -LiteralPath (Join-Path $vaeMseDir "diffusion_pytorch_model.safetensors")) {
        Write-Ok "Official CatVTON VAE (sd-vae-ft-mse) ready: $vaeMseDir"
    }
    if ((Test-Path -LiteralPath $CatVtonDir) -and ((Get-ChildItem -LiteralPath $CatVtonDir -File -ErrorAction SilentlyContinue | Measure-Object).Count -gt 0)) {
        Write-Ok "CatVTON attention weights ready: $CatVtonDir"
    } else {
        Write-Warn "CatVTON attention weights not placed yet: $CatVtonDir"
    }
    if (Test-Path -LiteralPath $loraPath) {
        $sizeMb = [math]::Round((Get-Item -LiteralPath $loraPath).Length / 1MB, 1)
        Write-Ok "TryVibe CatVTON LoRA ready ($sizeMb MB): $loraPath"
    } else {
        Write-Warn "TryVibe LoRA not placed yet: $loraPath (optional: train on free Colab/Kaggle T4 via ml/vton-train/notebooks/TryVibe_VTON_Train_Colab_T4.ipynb)"
    }
    if (Test-Path -LiteralPath $segB2Path) {
        $sizeMb = [math]::Round((Get-Item -LiteralPath $segB2Path).Length / 1MB, 1)
        Write-Ok "SegFormer-B2 (18-class ATR default) ONNX parser ready ($sizeMb MB): $segB2Path"
    }
    if (Test-Path -LiteralPath $segB0Path) {
        $sizeMb = [math]::Round((Get-Item -LiteralPath $segB0Path).Length / 1MB, 1)
        Write-Ok "SegFormer-B0 (TryVibe 8-class aux/fallback) ONNX parser ready ($sizeMb MB): $segB0Path"
    }
    if ((-not (Test-Path -LiteralPath $segB2Path)) -and (-not (Test-Path -LiteralPath $segB0Path))) {
        if (Test-Path -LiteralPath $segPath) {
            $sizeMb = [math]::Round((Get-Item -LiteralPath $segPath).Length / 1MB, 1)
            Write-Ok "Custom SegFormer ONNX parser ready ($sizeMb MB): $segPath"
        } else {
            Write-Warn "SegFormer ONNX not placed yet: $segPath (optional: train locally on 4GB GPU via ml/vton-train/train_segformer_local_4gb.py; OpenCV fallback active)"
        }
    }
}

function Invoke-Install {
    Write-Info "Setting up isolated GPU worker venv on D: drive: $VenvDir"
    Write-Info "All caches forced to D: -> UV_CACHE_DIR=$UvCacheDir | PIP_CACHE_DIR=$PipCacheDir | TEMP=$TmpDir"

    $uvExe = Resolve-UvExecutable
    $basePython = Resolve-Python312Executable

    if (-not (Test-Path -LiteralPath $VenvPython)) {
        if ($basePython) {
            Write-Info "Creating venv using Python 3.12 interpreter: $basePython"
            if ($uvExe) {
                & $uvExe venv --python $basePython $VenvDir --seed
            } else {
                & $basePython -m venv $VenvDir
            }
        } elseif ($uvExe) {
            Write-Info "Creating Python 3.12 venv via uv (stored inside $UvPythonDir on D:)..."
            & $uvExe venv --python 3.12 $VenvDir --seed
        } else {
            Write-Err "Python 3.11/3.12 or uv not found. Install Python 3.12 or uv first."
            exit 1
        }
        if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $VenvPython)) {
            Write-Err "Failed to create venv at $VenvDir"
            exit 1
        }
        Write-Ok "Created isolated venv at $VenvDir"
    } else {
        Write-Ok "Reusing existing venv at $VenvDir (idempotent)."
    }

    $torchIndexUrl = "https://download.pytorch.org/whl/$CudaIndex"
    $corePackages = @(
        "fastapi>=0.115.0",
        "uvicorn[standard]>=0.30.0",
        "pydantic-settings>=2.4.0",
        "python-multipart>=0.0.9",
        "pillow>=10.4.0",
        "opencv-python-headless>=4.10.0",
        "numpy>=1.26.0,<2.3.0",
        "safetensors>=0.4.5",
        "onnxruntime>=1.19.0",
        "diffusers>=0.30.0",
        "peft>=0.12.0",
        "accelerate>=0.33.0",
        "transformers>=4.44.0"
    )

    if ($uvExe) {
        Write-Info "Installing PyTorch CUDA ($CudaIndex) via uv pip into $VenvDir..."
        & $uvExe pip install --python $VenvPython --index-url $torchIndexUrl torch torchvision
        if ($LASTEXITCODE -ne 0) {
            Write-Err "PyTorch CUDA ($CudaIndex) install failed."
            exit 1
        }
        Write-Info "Installing diffusers, peft, accelerate, transformers, onnxruntime, fastapi via uv pip..."
        & $uvExe pip install --python $VenvPython @corePackages
        if ($LASTEXITCODE -ne 0) {
            Write-Err "Core worker packages install failed."
            exit 1
        }
    } else {
        Write-Info "Upgrading pip inside $VenvDir..."
        & $VenvPython -m pip install --upgrade pip --cache-dir $PipCacheDir
        Write-Info "Installing PyTorch CUDA ($CudaIndex) via pip..."
        & $VenvPython -m pip install --cache-dir $PipCacheDir --index-url $torchIndexUrl torch torchvision
        if ($LASTEXITCODE -ne 0) {
            Write-Err "PyTorch CUDA ($CudaIndex) install failed."
            exit 1
        }
        Write-Info "Installing diffusers, peft, accelerate, transformers, onnxruntime, fastapi via pip..."
        & $VenvPython -m pip install --cache-dir $PipCacheDir @corePackages
        if ($LASTEXITCODE -ne 0) {
            Write-Err "Core worker packages install failed."
            exit 1
        }
    }

    Write-Ok "Installation complete inside $VenvDir (ZERO bytes installed to C:)."
    Invoke-CheckGpu
}

function Invoke-RunWorker {
    if (-not (Test-Path -LiteralPath (Join-Path $WorkerDir "app\main.py"))) {
        Write-Err "Worker app not found at $WorkerDir\app\main.py"
        exit 1
    }

    if (-not (Test-Path -LiteralPath $VenvPython)) {
        Write-Err "GPU worker venv is not installed yet at $VenvDir."
        Write-Info "Run install first (100% on D: drive):"
        Write-Host "  powershell -ExecutionPolicy Bypass -File scripts/setup-local-vton-worker.ps1 -Install" -ForegroundColor Yellow
        exit 1
    }

    $port = if ($env:LOCAL_VTON_WORKER_PORT) { $env:LOCAL_VTON_WORKER_PORT } else { "4019" }
    if (-not $env:LOCAL_VTON_MODELS_DIR) { $env:LOCAL_VTON_MODELS_DIR = $ModelsDir }
    if (-not $env:LOCAL_VTON_LORA_PATH) { $env:LOCAL_VTON_LORA_PATH = Join-Path $LoraDir "tryvibe_catvton_lora.safetensors" }
    if (-not $env:LOCAL_VTON_SEGFORMER_ONNX) {
        $defaultSegB2 = Join-Path $SegformerDir "segformer_b2_clothes.onnx"
        $defaultSegB0 = Join-Path $SegformerDir "segformer_b0_clothes.onnx"
        $env:LOCAL_VTON_SEGFORMER_ONNX = if (Test-Path -LiteralPath $defaultSegB2) {
            $defaultSegB2
        } elseif (Test-Path -LiteralPath $defaultSegB0) {
            $defaultSegB0
        } else {
            $defaultSegB2
        }
    }
    if (-not $env:LOCAL_VTON_IDLE_UNLOAD_SECONDS) { $env:LOCAL_VTON_IDLE_UNLOAD_SECONDS = "60" }
    if (-not $env:LOCAL_VTON_INFER_WIDTH) { $env:LOCAL_VTON_INFER_WIDTH = "512" }
    if (-not $env:LOCAL_VTON_INFER_HEIGHT) { $env:LOCAL_VTON_INFER_HEIGHT = "680" }

    if (-not $AllowHubDownload) {
        $env:HF_HUB_OFFLINE = "1"
        $env:TRANSFORMERS_OFFLINE = "1"
        $env:DIFFUSERS_OFFLINE = "1"
        $offlineLabel = "1 (100% Offline - ZERO 3rd-party API calls)"
    } else {
        $env:LOCAL_VTON_OFFLINE_ONLY = "false"
        $offlineLabel = "0 (Hub download allowed)"
    }

    Write-Info "Starting TryVibe Self-Hosted Local VTON GPU Worker (100% Offline, 4 GB VRAM mode)..."
    Write-Info "  Endpoint  : http://127.0.0.1:$port"
    Write-Info "  Models    : $($env:LOCAL_VTON_MODELS_DIR)"
    Write-Info "  LoRA      : $($env:LOCAL_VTON_LORA_PATH)"
    Write-Info "  SegFormer : $($env:LOCAL_VTON_SEGFORMER_ONNX)"
    Write-Info "  Infer Res : $($env:LOCAL_VTON_INFER_WIDTH)x$($env:LOCAL_VTON_INFER_HEIGHT) -> 768x1024 | Idle Unload: $($env:LOCAL_VTON_IDLE_UNLOAD_SECONDS)s"
    Write-Info "  Offline   : HF_HUB_OFFLINE=$offlineLabel"

    Push-Location -LiteralPath $WorkerDir
    try {
        & $VenvPython -m uvicorn app.main:app --host 127.0.0.1 --port $port --workers 1
        exit $LASTEXITCODE
    } finally {
        Pop-Location
    }
}

# ------------------------------------------------------------------------------
# Main Entrypoint
# ------------------------------------------------------------------------------
Initialize-DDriveIsolation
Import-RootDotEnv -EnvPath (Join-Path $RepoRoot ".env")

if ($Help) {
    Show-Usage
    exit 0
}

if (-not $Install -and -not $CheckGpu -and -not $Run) {
    Show-Usage
    Invoke-CheckGpu
    exit 0
}

if ($Install) {
    Invoke-Install
}

if ($CheckGpu -and -not $Install) {
    Invoke-CheckGpu
}

if ($Run) {
    Invoke-RunWorker
}
