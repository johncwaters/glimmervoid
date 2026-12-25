import fs from 'node:fs';
import path from 'node:path';

function appendTranscriptLine(transcriptPath: string, line: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  fs.appendFileSync(transcriptPath, `${JSON.stringify(line)}\n`);
}

function appendClaudeReply(transcriptPath: string, messageId: string, timestampMs: number = Date.now(), costUSD?: number): void {
  appendTranscriptLine(transcriptPath, {
    type: 'assistant',
    timestamp: new Date(timestampMs).toISOString(),
    sessionId: path.basename(transcriptPath, '.jsonl'),
    requestId: `request-${messageId}`,
    costUSD,
    message: { id: messageId, model: 'claude-test', usage: { input_tokens: 1, output_tokens: 1 } },
  });
}

function appendCodexModel(rolloutPath: string, model: string): void {
  appendTranscriptLine(rolloutPath, { timestamp: new Date().toISOString(), type: 'turn_context', payload: { model } });
}

function appendCodexReply(rolloutPath: string, totalTokens: number): void {
  const usage = { input_tokens: 5, cached_input_tokens: 0, output_tokens: 5, reasoning_output_tokens: 0, total_tokens: 10 };
  appendTranscriptLine(rolloutPath, {
    timestamp: new Date().toISOString(),
    type: 'event_msg',
    payload: { type: 'token_count', info: { last_token_usage: usage, total_token_usage: { ...usage, input_tokens: totalTokens - 5, total_tokens: totalTokens } } },
  });
}

export { appendClaudeReply, appendCodexModel, appendCodexReply };
