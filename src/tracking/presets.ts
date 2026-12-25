import type { Pass } from './tiles';
import type { YoloxId } from './yolox';

export type Quality = 'fast' | 'accurate' | 'extreme';

/** Names and notes shown for each preset: i18n.ts. */
export interface QualityPreset {
  engine: 'mediapipe' | 'yolox';
  model: 'lite0' | YoloxId;
  stride: number;
  passes: Pass[];
  minScore: number;
}

export const QUALITY: Record<Quality, QualityPreset> = {
  fast: {
    engine: 'mediapipe',
    model: 'lite0',
    stride: 2,
    passes: ['split'],
    minScore: 0.3,
  },
  accurate: {
    engine: 'yolox',
    model: 'yolox_m',
    stride: 2,
    passes: ['split'],
    minScore: 0.3,
  },
  extreme: {
    engine: 'yolox',
    model: 'yolox_x',
    stride: 1,
    passes: ['roi', 'split', 'grid'],
    minScore: 0.25,
  },
};
