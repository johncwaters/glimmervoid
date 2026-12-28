import type { DirectorLesson, DirectorProposal, DirectorStateSnapshot } from '#shared/contracts/director.ts';

export type DirectorStatusTone = 'neutral' | 'warning' | 'accent';

export interface DirectorSummaryView {
  badgeText: string;
  tone: DirectorStatusTone;
  progressText: string;
  usageNotice: string | null;
  pendingCount: number;
  enabledLessonsCount: number;
  totalLessonsCount: number;
}

export function directorSummaryOf(snapshot: DirectorStateSnapshot | null): DirectorSummaryView {
  if (!snapshot) {
    return {
      badgeText: 'Loading Director.',
      tone: 'neutral',
      progressText: 'Loading Director state.',
      usageNotice: null,
      pendingCount: 0,
      enabledLessonsCount: 0,
      totalLessonsCount: 0,
    };
  }
  const pendingCount = snapshot.proposals.filter((proposal) => proposal.status === 'pending').length;
  const enabledLessonsCount = snapshot.lessons.filter((lesson) => lesson.enabled).length;
  const totalLessonsCount = snapshot.lessons.length;

  if (!snapshot.enabled) {
    return {
      badgeText: 'Off',
      tone: 'neutral',
      progressText: 'Turn on Director mode above to supervise stopped sessions.',
      usageNotice: null,
      pendingCount,
      enabledLessonsCount,
      totalLessonsCount,
    };
  }
  if (snapshot.usageGuardPaused) {
    return {
      badgeText: 'Paused (Usage Guard)',
      tone: 'warning',
      progressText: `Paused at ${snapshot.usageThresholdPercent}% usage threshold.`,
      usageNotice: snapshot.usageGuardReason ?? 'Paused by account usage guard.',
      pendingCount,
      enabledLessonsCount,
      totalLessonsCount,
    };
  }
  if (snapshot.mode === 'learning') {
    const progress = `${Math.min(snapshot.approvalsCount, snapshot.learningGoal)} / ${snapshot.learningGoal}`;
    return {
      badgeText: `Learning ${progress}`,
      tone: 'warning',
      progressText: `Approves ${progress} proposals before graduating to autonomous mode.`,
      usageNotice: null,
      pendingCount,
      enabledLessonsCount,
      totalLessonsCount,
    };
  }
  return {
    badgeText: 'Autonomous',
    tone: 'accent',
    progressText: `Sending obvious next steps automatically (${snapshot.approvalsCount} calibrated approvals).`,
    usageNotice: null,
    pendingCount,
    enabledLessonsCount,
    totalLessonsCount,
  };
}

export function pendingProposalsOf(snapshot: DirectorStateSnapshot | null): DirectorProposal[] {
  if (!snapshot) return [];
  return snapshot.proposals.filter((proposal) => proposal.status === 'pending');
}

export function pendingProposalForSession(snapshot: DirectorStateSnapshot | null, sessionId: string): DirectorProposal | null {
  if (!snapshot) return null;
  return snapshot.proposals.find((proposal) => proposal.sessionId === sessionId && proposal.status === 'pending') ?? null;
}

export function lessonScopeLabelOf(lesson: Pick<DirectorLesson, 'scope' | 'projectPath'>): string {
  if (lesson.scope === 'general' || !lesson.projectPath) return 'General';
  const segments = lesson.projectPath.replace(/\\/g, '/').split('/').filter((segment) => segment.length > 0);
  return segments[segments.length - 1] ?? lesson.projectPath;
}

export function lessonSourceLabelOf(source: DirectorLesson['source']): string {
  if (source === 'scan') return 'Scanned';
  if (source === 'approval') return 'Approval';
  if (source === 'rejection') return 'Rejection';
  return 'Manual';
}

export function scanButtonLabelOf(isScanning: boolean): string {
  return isScanning ? 'Scanning traces...' : 'Scan recent traces';
}
