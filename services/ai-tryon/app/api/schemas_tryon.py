from __future__ import annotations

from typing import Any, Literal

from pydantic import AliasChoices, BaseModel, ConfigDict, Field

# =============================================================================
# Request Models (matching packages/contracts/src/tryon.ts 1:1)
# =============================================================================


class SynthesizeGarmentBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    product_id: str = Field(default="", alias="productId")
    variant_id: str = Field(default="", alias="variantId")
    slot: str = Field(default="upper")
    name: str = Field(default="")
    garment_image_url: str = Field(
        default="",
        validation_alias=AliasChoices(
            "garmentImageUrl",
            "cleanGarmentUrl768x1024",
            "garment_image_url",
        ),
    )
    color_hex: str | None = Field(default=None, alias="colorHex")
    color_name: str | None = Field(default=None, alias="colorName")
    garment_category: str | None = Field(
        default=None,
        validation_alias=AliasChoices("garmentCategory", "garment_category"),
    )
    requires_full_body_framing: bool | None = Field(
        default=None,
        validation_alias=AliasChoices(
            "requiresFullBodyFraming",
            "requires_full_body_framing",
        ),
    )


class SynthesizeRequestBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    person_image_data_url: str | None = Field(
        default=None,
        validation_alias=AliasChoices(
            "personImageDataUrl",
            "personImageBase64",
            "imageDataUrl",
            "person_image_data_url",
        ),
    )
    person_object_key: str | None = Field(
        default=None,
        validation_alias=AliasChoices(
            "personObjectKey",
            "objectKey",
            "person_object_key",
        ),
    )
    temp_image_id: str | None = Field(default=None, alias="tempImageId")
    person_frame_hash: str | None = Field(
        default=None,
        validation_alias=AliasChoices(
            "personFrameHash",
            "sha256Hash",
            "person_frame_hash",
        ),
    )
    mode: str = Field(default="SINGLE")
    lighting_preset: Literal["morning", "atelier", "evening"] = Field(
        default="atelier",
        alias="lightingPreset",
    )
    privacy_consent: Any = Field(default=False, alias="privacyConsent")
    garment_category: str | None = Field(
        default=None,
        validation_alias=AliasChoices("garmentCategory", "garment_category"),
    )
    requires_full_body_framing: bool | None = Field(
        default=None,
        validation_alias=AliasChoices(
            "requiresFullBodyFraming",
            "requires_full_body_framing",
        ),
    )
    pose_landmarks: Any = Field(
        default=None,
        validation_alias=AliasChoices("poseLandmarks", "pose_landmarks"),
    )
    vision_hints: Any = Field(
        default=None,
        validation_alias=AliasChoices("visionHints", "vision_hints"),
    )
    garments: list[SynthesizeGarmentBody] = Field(min_length=1)
    simulate_failure: bool = Field(default=False, alias="simulateFailure")
    quality_mode: Literal["fast", "hd"] | None = Field(
        default=None,
        validation_alias=AliasChoices("qualityMode", "quality_mode"),
    )


class PurgeNowRequestBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    force_before_iso: str | None = Field(
        default=None,
        validation_alias=AliasChoices("force_before_iso", "forceBeforeIso"),
    )
    session_id: str | None = Field(
        default=None,
        validation_alias=AliasChoices("session_id", "sessionId", "jobId", "job_id"),
    )


class TryOnPosePointModel(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    x: float = Field(ge=0.0, le=1.0)
    y: float = Field(ge=0.0, le=1.0)
    visibility: float | None = Field(default=None, ge=0.0, le=1.0)


class TryOnFaceBoxModel(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    x: float = Field(ge=0.0, le=1.0)
    y: float = Field(ge=0.0, le=1.0)
    w: float = Field(ge=0.0, le=1.0)
    h: float = Field(ge=0.0, le=1.0)


class TryOnPoseLandmarksModel(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    nose: TryOnPosePointModel | None = None
    left_ear: TryOnPosePointModel | None = Field(default=None, alias="leftEar")
    right_ear: TryOnPosePointModel | None = Field(default=None, alias="rightEar")
    mouth_left: TryOnPosePointModel | None = Field(default=None, alias="mouthLeft")
    mouth_right: TryOnPosePointModel | None = Field(default=None, alias="mouthRight")
    left_shoulder: TryOnPosePointModel | None = Field(default=None, alias="leftShoulder")
    right_shoulder: TryOnPosePointModel | None = Field(default=None, alias="rightShoulder")
    left_elbow: TryOnPosePointModel | None = Field(default=None, alias="leftElbow")
    right_elbow: TryOnPosePointModel | None = Field(default=None, alias="rightElbow")
    left_wrist: TryOnPosePointModel | None = Field(default=None, alias="leftWrist")
    right_wrist: TryOnPosePointModel | None = Field(default=None, alias="rightWrist")
    left_pinky: TryOnPosePointModel | None = Field(default=None, alias="leftPinky")
    right_pinky: TryOnPosePointModel | None = Field(default=None, alias="rightPinky")
    left_index: TryOnPosePointModel | None = Field(default=None, alias="leftIndex")
    right_index: TryOnPosePointModel | None = Field(default=None, alias="rightIndex")
    left_thumb: TryOnPosePointModel | None = Field(default=None, alias="leftThumb")
    right_thumb: TryOnPosePointModel | None = Field(default=None, alias="rightThumb")
    left_hip: TryOnPosePointModel | None = Field(default=None, alias="leftHip")
    right_hip: TryOnPosePointModel | None = Field(default=None, alias="rightHip")
    left_knee: TryOnPosePointModel | None = Field(default=None, alias="leftKnee")
    right_knee: TryOnPosePointModel | None = Field(default=None, alias="rightKnee")
    left_ankle: TryOnPosePointModel | None = Field(default=None, alias="leftAnkle")
    right_ankle: TryOnPosePointModel | None = Field(default=None, alias="rightAnkle")
    chin_y: float | None = Field(default=None, alias="chinY", ge=0.0, le=1.0)
    face_box: TryOnFaceBoxModel | None = Field(default=None, alias="faceBox")
    landmarks: list[dict[str, Any]] | None = None


class CreateSessionRequestBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    temp_image_id: str = Field(alias="tempImageId", min_length=1)
    object_key: str = Field(alias="objectKey", min_length=1)
    sha256_hash: str = Field(alias="sha256Hash", min_length=16, max_length=128)
    mode: Literal["SINGLE", "MIX_MATCH_OUTFIT"] = "SINGLE"
    upper_product_id: str | None = Field(default=None, alias="upperProductId")
    upper_variant_id: str | None = Field(default=None, alias="upperVariantId")
    lower_product_id: str | None = Field(default=None, alias="lowerProductId")
    lower_variant_id: str | None = Field(default=None, alias="lowerVariantId")
    one_piece_product_id: str | None = Field(default=None, alias="onePieceProductId")
    one_piece_variant_id: str | None = Field(default=None, alias="onePieceVariantId")
    outerwear_product_id: str | None = Field(default=None, alias="outerwearProductId")
    outerwear_variant_id: str | None = Field(default=None, alias="outerwearVariantId")
    garments: list[SynthesizeGarmentBody] | None = None
    pose_landmarks: TryOnPoseLandmarksModel | list[dict[str, Any]] | None = Field(
        default=None,
        validation_alias=AliasChoices("poseLandmarks", "pose_landmarks"),
    )
    garment_category: str | None = Field(
        default=None,
        validation_alias=AliasChoices("garmentCategory", "garment_category"),
    )
    requires_full_body_framing: bool | None = Field(
        default=None,
        validation_alias=AliasChoices(
            "requiresFullBodyFraming",
            "requires_full_body_framing",
        ),
    )
    vision_hints: Any = Field(
        default=None,
        validation_alias=AliasChoices("visionHints", "vision_hints"),
    )
    privacy_consent: Any = Field(default=False, alias="privacyConsent")
    simulate_failure: bool = Field(default=False, alias="simulateFailure")


class CreateBookmarkRequestBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    session_id: str = Field(alias="sessionId", min_length=1)
    upper_sku_id: str | None = Field(default=None, alias="upperSkuId")
    lower_sku_id: str | None = Field(default=None, alias="lowerSkuId")
    one_piece_sku_id: str | None = Field(default=None, alias="onePieceSkuId")
    label: str | None = Field(default=None, max_length=120)


SIGNAL_TYPES = Literal[
    "OPEN_MODAL",
    "TRYON_COMPLETED",
    "SIZE_ADVISED",
    "ADD_TO_CART_AFTER_TRYON",
    "PURCHASE_AFTER_TRYON",
    "LIVE_VIDEO_HOTSWAP",
    "LIVE_VIDEO_SNAPSHOT",
    "MO_PHONG_THU",
    "THU_THANH_CONG",
    "THEM_GIO_SAU_THU",
    "MUA_SAU_THU",
    "MODEL_COMBO_RENDERED",
    "MODEL_STYLING_SAVED",
    "MODEL_STYLING_PERSONAL_TRYON",
]


class CreateSignalRequestBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    product_id: str = Field(alias="productId", min_length=1)
    sku_id: str | None = Field(
        default=None,
        validation_alias=AliasChoices("skuId", "variantId", "sku_id", "variant_id"),
    )
    sku_code: str | None = Field(default=None, alias="skuCode")
    size_code: str | None = Field(default=None, alias="sizeCode")
    session_id: str | None = Field(default=None, alias="sessionId")
    signal_type: SIGNAL_TYPES | None = Field(default=None, alias="signalType")
    event_type: SIGNAL_TYPES | None = Field(default=None, alias="eventType")


class LookbookGenerateRequestBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    product_id: str | None = Field(
        default=None,
        validation_alias=AliasChoices("productId", "garmentProductId", "spuId", "product_id"),
    )
    variant_id: str | None = Field(default=None, alias="variantId")
    garment_image_url: str | None = Field(default=None, alias="garmentImageUrl")
    garment_image_data_url: str | None = Field(default=None, alias="garmentImageDataUrl")
    model_image_url: str | None = Field(default=None, alias="modelImageUrl")
    model_image_data_url: str | None = Field(default=None, alias="modelImageDataUrl")
    virtual_model_code: str | None = Field(default=None, alias="virtualModelCode")
    season_slug: str | None = Field(default=None, alias="seasonSlug")
    season_name: str | None = Field(default=None, alias="seasonName")
    garment_category: str | None = Field(default=None, alias="garmentCategory")
    lighting_preset: Literal["morning", "atelier", "evening"] | None = Field(
        default=None,
        alias="lightingPreset",
    )
    scene_prompt: str | None = Field(
        default=None,
        validation_alias=AliasChoices("scenePrompt", "promptNotes", "scene_prompt"),
        max_length=500,
    )
    product_name: str | None = Field(
        default=None,
        validation_alias=AliasChoices("productName", "garmentTitle", "product_name"),
    )


class StreamOfferRequestBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    session_id: str | None = Field(default=None, alias="sessionId")
    sdp: str = Field(min_length=1)
    type: Literal["offer"] = "offer"
    privacy_consent: Any = Field(default=False, alias="privacyConsent")
    garment_product_id: str | None = Field(
        default=None,
        validation_alias=AliasChoices("garmentProductId", "garmentId", "productId"),
    )
    garment_variant_id: str | None = Field(default=None, alias="garmentVariantId")
    garment_category: str | None = Field(default=None, alias="garmentCategory")
    garment_name: str | None = Field(
        default=None,
        validation_alias=AliasChoices("garmentName", "garment_name", "title"),
    )
    garment_image_url: str | None = Field(default=None, alias="garmentImageUrl")
    garment_image_b64: str | None = Field(
        default=None,
        validation_alias=AliasChoices("garmentImageB64", "garment_image_b64", "garmentImageDataUrl"),
    )
    ice_candidates: list[dict[str, Any]] | None = Field(default=None, alias="iceCandidates")
    max_duration_seconds: int | None = Field(
        default=None,
        validation_alias=AliasChoices("maxDurationSeconds", "maxSeconds"),
    )


class StreamHotSwapRequestBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    privacy_consent: Any = Field(default=False, alias="privacyConsent")
    garment_image_b64: str | None = Field(
        default=None,
        validation_alias=AliasChoices("garmentImageB64", "garment_image_b64", "garmentImageDataUrl"),
    )
    garment_image_url: str | None = Field(
        default=None,
        validation_alias=AliasChoices("garmentImageUrl", "garment_image_url"),
    )
    garment_name: str | None = Field(
        default=None,
        validation_alias=AliasChoices("garmentName", "garment_name", "title"),
    )
    cloth_type: str | None = Field(
        default=None,
        validation_alias=AliasChoices("clothType", "cloth_type", "garmentCategory"),
    )


class MotionClipRequestBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    session_id: str | None = Field(default=None, alias="sessionId")
    privacy_consent: Any = Field(default=False, alias="privacyConsent")
    frames_b64: list[str] | None = Field(
        default=None,
        validation_alias=AliasChoices("framesB64", "frames_b64"),
    )
    video_b64: str | None = Field(
        default=None,
        validation_alias=AliasChoices("videoB64", "video_b64"),
    )
    garment_image_b64: str | None = Field(
        default=None,
        validation_alias=AliasChoices("garmentImageB64", "garment_image_b64", "garmentImageDataUrl"),
    )
    garment_image_url: str | None = Field(
        default=None,
        validation_alias=AliasChoices("garmentImageUrl", "garment_image_url"),
    )
    cloth_type: str | None = Field(
        default=None,
        validation_alias=AliasChoices("clothType", "cloth_type"),
    )
    garment_category: str | None = Field(
        default=None,
        validation_alias=AliasChoices("garmentCategory", "garment_category"),
    )
    engine: str = Field(default="catv2ton")
    duration_seconds: float | None = Field(
        default=None,
        validation_alias=AliasChoices("durationSeconds", "duration_seconds"),
    )
    fps: int = Field(default=16, ge=4, le=30)


class StreamTokenRequestBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    session_id: str | None = Field(default=None, alias="sessionId")
    privacy_consent: Any = Field(default=False, alias="privacyConsent")
    cloth_type: str | None = Field(default=None, alias="clothType")


class TestExpireSessionBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    session_id: str | None = Field(default=None, alias="sessionId")
    temp_image_id: str | None = Field(default=None, alias="tempImageId")


class SeasonRestyleSelectionBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    slot_key: Literal["TOP", "BOTTOM", "ONE_PIECE", "OUTERWEAR", "ACCESSORY"] = Field(
        alias="slotKey"
    )
    product_id: str = Field(alias="productId", min_length=1)
    variant_id: str = Field(alias="variantId", min_length=1)
    color_hex: str = Field(alias="colorHex", min_length=4, max_length=16)
    color_key: str | None = Field(default=None, alias="colorKey")
    sheen: Literal["silk", "linen", "tweed", "leather"] | None = None


class SeasonRestyleRequestBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    selections: list[SeasonRestyleSelectionBody] = Field(min_length=1)
    combo_key: str | None = Field(default=None, alias="comboKey")
    hash: str | None = Field(default=None, alias="hash")



class LiveGarmentRigItemBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    product_id: str = Field(default="", alias="productId")
    variant_id: str = Field(default="", alias="variantId")
    slot: str = Field(default="upper")
    name: str = Field(default="")
    garment_image_url: str = Field(
        default="",
        validation_alias=AliasChoices(
            "garmentImageUrl",
            "cleanGarmentUrl768x1024",
            "garment_image_url",
        ),
    )
    garment_rgba_data_url: str = Field(
        default="",
        validation_alias=AliasChoices(
            "garmentRgbaDataUrl",
            "garmentBase64",
            "garmentImageBase64",
            "garment_rgba_data_url",
            "garment_base64",
        ),
    )
    color_hex: str | None = Field(default=None, alias="colorHex")
    color_name: str | None = Field(default=None, alias="colorName")


class LiveGarmentRigRequestBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    garments: list[LiveGarmentRigItemBody] = Field(min_length=1, max_length=3)
    ambient_frame_base64: str | None = Field(
        default=None,
        validation_alias=AliasChoices(
            "ambientFrameBase64",
            "ambientFrameDataUrl",
            "ambient_frame_base64",
            "ambient_frame_data_url",
        ),
    )
    privacy_consent: Any = Field(default=None, alias="privacyConsent")



class LiveFrameRequestBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    person_image_data_url: str = Field(
        validation_alias=AliasChoices(
            "personImageDataUrl",
            "frameDataUrl",
            "imageDataUrl",
            "imageBase64",
        ),
        min_length=32,
        max_length=14_500_000,
    )
    privacy_consent: Any = Field(default=False, alias="privacyConsent")
    lighting_preset: Literal["morning", "atelier", "evening"] = Field(
        default="atelier",
        alias="lightingPreset",
    )
    pose_landmarks: Any = Field(
        default=None,
        validation_alias=AliasChoices("poseLandmarks", "pose_landmarks"),
    )
    garments: list[SynthesizeGarmentBody] = Field(min_length=1, max_length=3)



class TryOnVisionInspectPayload(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    task: Literal["PORTRAIT_PREFLIGHT", "GARMENT_ANALYZE", "RESULT_STYLIST"]
    image_data_url: str = Field(
        alias="imageDataUrl",
        min_length=32,
        max_length=14_500_000,
    )
    privacy_consent: bool | None = Field(default=None, alias="privacyConsent")
    garment_summary: str | None = Field(
        default=None,
        alias="garmentSummary",
        max_length=240,
    )
    target_category: Literal["UPPER", "LOWER", "OVERALL", "NONE"] | None = Field(
        default=None,
        alias="targetCategory",
    )
    requires_full_body: bool | None = Field(default=None, alias="requiresFullBody")



class TryOnMultiLayerScanPayload(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    image_data_url: str = Field(
        validation_alias=AliasChoices(
            "imageDataUrl",
            "image_data_url",
            "imageBase64",
            "image_b64",
        ),
        min_length=32,
        max_length=14_500_000,
    )
    target_slots: list[Literal["upper", "lower", "onePiece", "outerwear"]] | None = Field(
        default=None,
        validation_alias=AliasChoices("targetSlots", "target_slots"),
        min_length=1,
        max_length=3,
    )
    garment_summary: str | None = Field(
        default=None,
        validation_alias=AliasChoices("garmentSummary", "garment_summary"),
        max_length=240,
    )



class LiveVideoTunnelHotReloadBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    raw_env_block: str | None = Field(
        default=None,
        validation_alias=AliasChoices("rawEnvBlock", "raw_env_block"),
        max_length=4096,
    )
    remote_stream_vton_url: str | None = Field(
        default=None,
        validation_alias=AliasChoices("remoteStreamVtonUrl", "remote_stream_vton_url"),
        max_length=512,
    )
    remote_stream_vton_secret: str | None = Field(
        default=None,
        validation_alias=AliasChoices("remoteStreamVtonSecret", "remote_stream_vton_secret"),
        max_length=512,
    )
    live_video_provider: str | None = Field(
        default=None,
        validation_alias=AliasChoices(
            "liveVideoProvider",
            "live_video_provider",
            "tryonLiveVideoProvider",
            "tryon_live_video_provider",
        ),
        max_length=64,
    )
    persist_to_env: bool | None = Field(
        default=None,
        validation_alias=AliasChoices("persistToEnv", "persist_to_env"),
    )


