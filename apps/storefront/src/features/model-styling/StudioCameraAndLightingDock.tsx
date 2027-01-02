'use client';

import {
  LIGHTING_MOOD_OPTIONS,
  type CameraFraming,
  type LightingMoodPreset,
  type ModelStageSide,
  type StudioStageRenderMode,
} from './unified-model-styling-state';
import styles from './unified-model-styling.module.css';

export interface StudioCameraAndLightingDockProps {
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  cameraFraming: CameraFraming;
  onChangeCameraFraming: (framing: CameraFraming) => void;
  viewSide: ModelStageSide;
  canFlipToBack: boolean;
  onFlipSide: () => void;
  onOpenFabricInspector: () => void;
  isCustomizedFromPreset: boolean;
  onResetToInitialPreset: () => void | Promise<void>;
  lightingMood: LightingMoodPreset;
  onChangeLightingMood: (mood: LightingMoodPreset) => void;
  stageRenderMode?: StudioStageRenderMode;
  onChangeStageRenderMode?: (mode: StudioStageRenderMode) => void;
  isBusy?: boolean;
  isBootstrapping?: boolean;
  className?: string;
}

/**
 * Floating Bottom-Center Frosted Glass Camera & Studio Lighting Dock.
 * - Row 1: Hoàn tác, Làm lại, Toàn thân/Cận thân camera framing toggle, Trước/Sau flip, Soi vải, Đặt lại
 * - Row 2: 4 zero-VRAM CSS lighting mood presets (Ban ngày, Phòng Lạnh, Phòng Ấm, Tiệc Tối)
 */
export function StudioCameraAndLightingDock({
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  cameraFraming,
  onChangeCameraFraming,
  viewSide,
  canFlipToBack,
  onFlipSide,
  onOpenFabricInspector,
  isCustomizedFromPreset,
  onResetToInitialPreset,
  lightingMood,
  onChangeLightingMood,
  stageRenderMode = 'PHOTO_STUDIO',
  onChangeStageRenderMode,
  isBusy = false,
  isBootstrapping = false,
  className = '',
}: StudioCameraAndLightingDockProps) {
  const isLocked = isBusy || isBootstrapping;
  const is3DMode = stageRenderMode === 'AVATAR_3D';
  const canReset = isCustomizedFromPreset || cameraFraming === 'MID';

  const toolBtnBase =
    'inline-flex h-8 cursor-pointer items-center justify-center gap-1 rounded-full border border-[#FFFFFF]/16 bg-[#18181B]/85 px-2.5 text-[11px] font-medium whitespace-nowrap text-[#E5E5E5] transition-all duration-150 hover:border-[#FFFFFF]/60 hover:bg-[#27272A] hover:text-[#FFFFFF] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[#FFFFFF] disabled:cursor-not-allowed disabled:opacity-40';

  return (
    <div
      data-testid="studio-camera-lighting-dock"
      role="toolbar"
      aria-label="Điều khiển góc máy và ánh sáng sảnh studio"
      className={`${styles.floatingGlassCard} pointer-events-auto flex w-fit max-w-full flex-col items-center gap-1.5 px-2.5 py-2 ${className}`.trim()}
    >
      {/* Row 1: Stage Mode (3D Xoay 360° | Ảnh Studio) + Camera Framing & Stage Tools */}
      <div className="flex max-w-full flex-wrap items-center justify-center gap-1.5">
        {/* Prominent 1-Tap 3D 360° vs Studio Photo Switcher */}
        {onChangeStageRenderMode ? (
          <>
            <div
              role="group"
              aria-label="Chế độ hiển thị người mẫu 3D hoặc Ảnh Studio"
              data-testid="stage-render-mode-switcher"
              className="inline-flex items-center gap-0.5 rounded-full border border-[#FFFFFF]/35 bg-[#111214]/95 p-0.5 shadow-[0_0_18px_-6px_rgba(255,255,255,0.35)]"
            >
              <button
                type="button"
                data-testid="stage-mode-3d-btn"
                aria-pressed={is3DMode}
                disabled={isBootstrapping}
                onClick={() => onChangeStageRenderMode('AVATAR_3D')}
                className={`inline-flex h-7 cursor-pointer items-center gap-1 rounded-full px-2.5 text-[11px] font-medium whitespace-nowrap transition-all disabled:cursor-not-allowed disabled:opacity-45 ${
                  is3DMode
                    ? 'bg-[#FFFFFF] font-semibold text-[#111111] shadow-xs'
                    : 'text-[#E5E5E5]/85 hover:text-[#FFFFFF]'
                }`}
              >
                <span aria-hidden="true" className="text-[11px] leading-none">
                  ⟳
                </span>
                <span>3D Xoay 360°</span>
              </button>

              <button
                type="button"
                data-testid="stage-mode-photo-btn"
                aria-pressed={!is3DMode}
                disabled={isBootstrapping}
                onClick={() => onChangeStageRenderMode('PHOTO_STUDIO')}
                className={`inline-flex h-7 cursor-pointer items-center rounded-full px-2.5 text-[11px] font-medium whitespace-nowrap transition-all disabled:cursor-not-allowed disabled:opacity-45 ${
                  !is3DMode
                    ? 'bg-[#FFFFFF] font-semibold text-[#111111] shadow-xs'
                    : 'text-[#E5E5E5]/85 hover:text-[#FFFFFF]'
                }`}
              >
                Ảnh Studio
              </button>
            </div>

            <span
              aria-hidden="true"
              className="hidden h-4 w-px bg-[#FFFFFF]/16 sm:inline-block"
            />
          </>
        ) : null}

        {/* Undo / Redo History Controls */}
        <div
          role="group"
          aria-label="Lịch sử bước phối đồ"
          className="inline-flex items-center gap-1"
        >
          <button
            type="button"
            data-testid="dock-undo-btn"
            disabled={!canUndo || isLocked}
            onClick={onUndo}
            title="Hoàn tác bước phối"
            aria-label="Hoàn tác bước phối"
            className={toolBtnBase}
          >
            <span aria-hidden="true" className="text-[12.5px] leading-none">
              ↶
            </span>
            <span className="hidden sm:inline">Hoàn tác</span>
          </button>

          <button
            type="button"
            data-testid="dock-redo-btn"
            disabled={!canRedo || isLocked}
            onClick={onRedo}
            title="Làm lại bước phối"
            aria-label="Làm lại bước phối"
            className={toolBtnBase}
          >
            <span aria-hidden="true" className="text-[12.5px] leading-none">
              ↷
            </span>
            <span className="hidden sm:inline">Làm lại</span>
          </button>
        </div>

        <span
          aria-hidden="true"
          className="hidden h-4 w-px bg-[#FFFFFF]/16 sm:inline-block"
        />

        {/* Camera Framing Toggle: [⊞ Toàn thân | Cận thân] */}
        <div
          role="group"
          aria-label="Chuyển góc máy toàn thân hoặc cận thân"
          className="inline-flex items-center gap-0.5 rounded-full border border-[#FFFFFF]/22 bg-[#111214]/90 p-0.5"
        >
          <button
            type="button"
            data-testid="dock-camera-full-btn"
            aria-pressed={cameraFraming === 'FULL'}
            disabled={isBootstrapping}
            onClick={() => onChangeCameraFraming('FULL')}
            className={`inline-flex h-7 cursor-pointer items-center gap-1 rounded-full px-2.5 text-[11px] font-medium whitespace-nowrap transition-all disabled:cursor-not-allowed disabled:opacity-45 ${
              cameraFraming === 'FULL'
                ? 'bg-[#FFFFFF] font-semibold text-[#111111] shadow-xs'
                : 'text-[#E5E5E5]/80 hover:text-[#FFFFFF]'
            }`}
          >
            <span aria-hidden="true" className="text-[11px] leading-none">
              ⊞
            </span>
            <span>Toàn thân</span>
          </button>

          <button
            type="button"
            data-testid="dock-camera-mid-btn"
            aria-pressed={cameraFraming === 'MID'}
            disabled={isBootstrapping}
            onClick={() => onChangeCameraFraming('MID')}
            className={`inline-flex h-7 cursor-pointer items-center rounded-full px-2.5 text-[11px] font-medium whitespace-nowrap transition-all disabled:cursor-not-allowed disabled:opacity-45 ${
              cameraFraming === 'MID'
                ? 'bg-[#FFFFFF] font-semibold text-[#111111] shadow-xs'
                : 'text-[#E5E5E5]/80 hover:text-[#FFFFFF]'
            }`}
          >
            Cận thân
          </button>
        </div>

        <span
          aria-hidden="true"
          className="hidden h-4 w-px bg-[#FFFFFF]/16 sm:inline-block"
        />

        {/* Front / Back Flip (always enabled in 3D 360° mode) */}
        <button
          type="button"
          data-testid="stage-flip-side-btn"
          aria-pressed={viewSide === 'BACK'}
          disabled={(!canFlipToBack && !is3DMode) || isLocked}
          onClick={onFlipSide}
          title="Xoay mặt trước hoặc mặt sau"
          aria-label="Xoay mặt trước hoặc mặt sau"
          className={`${toolBtnBase} ${
            viewSide === 'BACK'
              ? '!border-[#FFFFFF] !bg-[#FFFFFF]/20 !text-[#FFFFFF]'
              : ''
          }`}
        >
          <span aria-hidden="true" className="text-[12px] leading-none">
            ↻
          </span>
          <span>Trước / Sau</span>
        </button>

        {/* Fabric Macro Inspector */}
        <button
          type="button"
          data-testid="stage-fabric-inspector-btn"
          disabled={isBootstrapping}
          onClick={onOpenFabricInspector}
          title="Soi cận cảnh chất liệu vải"
          aria-label="Soi cận cảnh chất liệu vải"
          className={toolBtnBase}
        >
          <span aria-hidden="true" className="text-[12px] leading-none">
            ◎
          </span>
          <span>Soi vải</span>
        </button>

        {/* Reset to Initial Preset */}
        <button
          type="button"
          data-testid="dock-reset-btn"
          disabled={isLocked || !canReset}
          onClick={() => {
            void onResetToInitialPreset();
          }}
          title="Đặt lại về bộ phối gốc"
          aria-label="Đặt lại về bộ phối gốc"
          className={`${toolBtnBase} ${
            isCustomizedFromPreset
              ? '!border-[#FFFFFF] !bg-[#FFFFFF]/20 !text-[#FFFFFF] shadow-[0_0_16px_-4px_rgba(255,255,255,0.35)]'
              : ''
          }`}
        >
          <span aria-hidden="true" className="text-[12px] leading-none">
            ↺
          </span>
          <span>Đặt lại</span>
        </button>
      </div>

      {/* Row 2: Hall Lighting Mood Filter (4 CSS Mood Presets) */}
      <div
        role="group"
        aria-label="Chế độ ánh sáng sảnh studio"
        className={`flex max-w-full items-center gap-1.5 overflow-x-auto border-t border-[#FFFFFF]/12 pt-1.5 ${styles.noScrollbar}`}
      >
        <span className="shrink-0 pr-0.5 text-[10px] font-medium tracking-[0.12em] whitespace-nowrap text-[#A1A1AA] uppercase">
          Ánh sáng:
        </span>

        {LIGHTING_MOOD_OPTIONS.map((mood) => {
          const isSelected = lightingMood === mood.id;
          return (
            <button
              key={mood.id}
              type="button"
              data-testid={`lighting-mood-${mood.id}`}
              aria-pressed={isSelected}
              onClick={() => onChangeLightingMood(mood.id)}
              className={`inline-flex h-6.5 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-[10.5px] font-medium whitespace-nowrap transition-all duration-200 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[#FFFFFF] ${
                isSelected
                  ? 'border-[#FFFFFF] bg-[#FFFFFF]/18 text-[#FFFFFF] shadow-[0_0_12px_-4px_rgba(255,255,255,0.32)]'
                  : 'border-[#FFFFFF]/14 bg-[#111214]/70 text-[#E5E5E5]/75 hover:border-[#FFFFFF]/45 hover:text-[#FFFFFF]'
              }`}
            >
              <span
                aria-hidden="true"
                className="h-2.5 w-2.5 shrink-0 rounded-full border border-white/35"
                style={{
                  background: `radial-gradient(circle at 35% 35%, ${mood.accentHex}, ${mood.swatchHex})`,
                  boxShadow: isSelected
                    ? `0 0 8px ${mood.accentHex}`
                    : undefined,
                }}
              />
              <span>{mood.labelVi}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
