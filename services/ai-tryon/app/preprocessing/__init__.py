"""Garment preprocessing, Magic Bytes validation, and Pillow 3:4 portrait normalization."""

from app.preprocessing.normalizer import (
    ASPECT_RATIO_SPECS,
    AspectRatioPreset,
    GarmentNormalizer,
    GarmentValidationResult,
    ImageHeaderInfo,
    MagicBytesCheckResult,
    NormalizationPlan,
    enhance_webcam_portrait_adaptive,
    inspect_image_bytes,
    normalize_user_portrait_3x4,
    validate_magic_bytes,
)

__all__ = [
    "ASPECT_RATIO_SPECS",
    "AspectRatioPreset",
    "GarmentNormalizer",
    "GarmentValidationResult",
    "ImageHeaderInfo",
    "MagicBytesCheckResult",
    "NormalizationPlan",
    "enhance_webcam_portrait_adaptive",
    "inspect_image_bytes",
    "normalize_user_portrait_3x4",
    "validate_magic_bytes",
]
