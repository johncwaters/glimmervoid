export interface CompanionPoint {
    x: number;
    y: number;
}
export type CompanionFacing = 'left' | 'right';
export interface CompanionNest {
    x: number;
    y: number;
    facing?: CompanionFacing;
}
export interface CompanionPerch {
    x: number;
    y: number;
    facing?: CompanionFacing;
}
export type CompanionReaction = 'croak' | 'ruffle' | 'barrel';
export interface CompanionAnchor {
    feet: CompanionPoint;
    head: CompanionPoint;
    beak: CompanionPoint;
    moveName: string;
    feeling: string;
    isSleeping: boolean;
}
export interface CompanionOptions {
    scale?: number;
    rimColor?: string | null;
    shadowColor?: string;
    sleepSettleSeconds?: number;
    minTop?: number;
    nest?: CompanionNest;
    onFrame?: (anchor: CompanionAnchor) => void;
}
export interface CompanionController {
    perchAt(target: CompanionPerch): void;
    setNest(nest: CompanionNest): void;
    goHome(): void;
    peckAt(target: CompanionPoint): void;
    lookAt(point: CompanionPoint | null): void;
    react(clipName: CompanionReaction): void;
    sleep(): void;
    wake(): void;
    getAnchor(): CompanionAnchor;
    destroy(): void;
}
export declare function mountCompanion(container: HTMLElement, options?: CompanionOptions): Promise<CompanionController>;
