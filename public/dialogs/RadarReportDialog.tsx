import type { JSX } from '@solidjs/web';
import { createSandboxedFrame } from '../SandboxedFrame.tsx';
import { Button } from '../ui/Button.tsx';
import { mountIsland } from '../ui/island.ts';

interface RadarReportDialogProps {
  titleId: string;
  issueId: string;
  issueTitle?: string;
  format?: string;
  content?: string;
  message?: string;
  error?: string;
  close: () => void;
}

function RadarReportDialog(props: RadarReportDialogProps): JSX.Element {
  const metaText = () => props.issueTitle || props.issueId || '';
  const isHtmlReport = () => props.format === 'html' && !props.error && !props.message;
  const body = () => (
    isHtmlReport()
      ? createSandboxedFrame({
        source: { kind: 'srcdoc', html: props.content || '' },
        className: 'dialog-report-frame',
        title: 'Investigation report',
        allowsScripts: false,
      })
      : (
        <pre class={props.error ? 'dialog-report-body dialog-report-error' : 'dialog-report-body'}>
          {props.error || props.message || props.content || ''}
        </pre>
      )
  );

  return (
    <>
      <h3 class="dialog-title" id={props.titleId}>Investigation report</h3>
      <div class="dialog-report-meta">{metaText()}</div>
      {body()}
      <div class="dialog-actions">
        <Button
          variant="secondary"
          label="Close"
          ref={(element) => { requestAnimationFrame(() => element.focus()); }}
          onClick={() => props.close()}
        />
      </div>
    </>
  );
}

export function mountRadarReportDialog(host: HTMLElement, props: RadarReportDialogProps): void {
  mountIsland(host, () => <RadarReportDialog {...props} />);
}
