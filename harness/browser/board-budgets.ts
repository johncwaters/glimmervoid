interface ResponseBudget {
  frames: number;
  cpuMs: number;
}

export const ZOOM_ANCHOR_DRIFT_BUDGET_PX = 2;
export const TRACKING_FRAME_BUDGET = 1;
export const GESTURE_FRAME_CPU_BUDGET_MS = 16;
export const SELECTION_OUTLINE_BUDGET: ResponseBudget = { frames: 3, cpuMs: 100 };
export const PEN_DOWN_CPU_BUDGET_MS = 32;
export const INK_GAP_BUDGET_PX = 4;
export const INK_SPEED_PX_PER_SECOND = 2000;
export const NOTE_CARET_BUDGET: ResponseBudget = { frames: 6, cpuMs: 200 };
export const BOARD_FEEL_ELEMENT_COUNT = 1000;
