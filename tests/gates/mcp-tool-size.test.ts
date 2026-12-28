import '../helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';

import { GROUPED_TOOLS, inputSchemaFor } from '../../mcp/core/tools.ts';
import { DISPLAY_EXPLAIN_LINE, serverInstructionsWith } from '../../mcp/core/instructions.ts';
import { SUPERVISION_LINE } from '../../server/core/session-routes-core.ts';
import { AGENT_COMMAND_HELP } from '../../server/core/agent-api-core.ts';
import { DISPLAY_LIMITS, DisplayElement } from '../../shared/contracts/session-displays.ts';

const AGY_ACP_TOOL_DECLARATION_BUDGET_BYTES = 18_000;
const ALWAYS_LOADED_GUIDANCE_BUDGET_CHARS = 44_160;

test('every MCP tool declaration fits under the agy 19.7 KB size cap with headroom', () => {
  const oversizedTools: string[] = [];
  for (const tool of GROUPED_TOOLS) {
    const inputSchema = z.toJSONSchema(inputSchemaFor(tool, Object.keys(tool.actions)), { io: 'input' });
    const serializedDeclaration = JSON.stringify({
      name: tool.name,
      title: tool.title,
      description: tool.description,
      inputSchema,
    });
    const declarationBytes = Buffer.byteLength(serializedDeclaration, 'utf8');
    if (declarationBytes > AGY_ACP_TOOL_DECLARATION_BUDGET_BYTES) {
      oversizedTools.push(`${tool.name}: ${declarationBytes} bytes (limit ${AGY_ACP_TOOL_DECLARATION_BUDGET_BYTES})`);
    }
  }
  assert.deepEqual(
    oversizedTools,
    [],
    `MCP tool declarations exceed ${AGY_ACP_TOOL_DECLARATION_BUDGET_BYTES} bytes (agy drops eager tools past ~19.7 KB): ${oversizedTools.join(', ')}`,
  );
});

test('a Focus session starts with no more Glimmervoid guidance than the last measured total', () => {
  const upfrontToolDeclarations = GROUPED_TOOLS.filter((tool) => tool.loadsUpfront).map((tool) => JSON.stringify({
    description: tool.description,
    inputSchema: z.toJSONSchema(inputSchemaFor(tool, Object.keys(tool.actions)), { io: 'input' }),
  }));
  const alwaysLoadedGuidance = [serverInstructionsWith([], { asksForDone: true }), ...upfrontToolDeclarations, SUPERVISION_LINE, DISPLAY_EXPLAIN_LINE];
  const alwaysLoadedChars = alwaysLoadedGuidance.reduce((total, text) => total + text.length, 0);
  assert.ok(alwaysLoadedChars <= ALWAYS_LOADED_GUIDANCE_BUDGET_CHARS, `always-loaded guidance is ${alwaysLoadedChars} characters (budget ${ALWAYS_LOADED_GUIDANCE_BUDGET_CHARS}); say a rule once, where the agent reads it when it applies, before raising the budget`);
});

test('the display tool and CLI help name every element type and active limit the display schema enforces', () => {
  const displayTool = GROUPED_TOOLS.find((tool) => tool.name === 'display');
  assert.ok(displayTool);
  const elementTypes = DisplayElement.options.map((option) => option.shape.type.value);
  const typesNamedBy = (text: string) => elementTypes.filter((elementType) => new RegExp(`\\b${elementType}\\b`).test(text));
  assert.deepEqual(typesNamedBy(displayTool.description), elementTypes, 'the display tool description lists every element type');
  assert.deepEqual(typesNamedBy(AGENT_COMMAND_HELP.display.summary), elementTypes, 'the display CLI summary lists every element type');
  const expectedLimits = [
    `<=${DISPLAY_LIMITS.labelChars}`,
    `<=${DISPLAY_LIMITS.cellChars}`,
    `<=${DISPLAY_LIMITS.metricLabelChars}`,
    `<=${DISPLAY_LIMITS.changeChars}`,
    `<=${DISPLAY_LIMITS.textChars}`,
    `<=${DISPLAY_LIMITS.detailChars}`,
    `<=${DISPLAY_LIMITS.flowLabelChars}`,
    `<=${DISPLAY_LIMITS.edgeLabelChars}`,
    `<=${DISPLAY_LIMITS.flowNodesPerRank}/rank`,
    `<=${DISPLAY_LIMITS.tabs} tabs`,
    `<=${DISPLAY_LIMITS.images} pictures`,
    `<=${DISPLAY_LIMITS.pages} pages`,
    `${DISPLAY_LIMITS.pageHeightMin}-${DISPLAY_LIMITS.pageHeightMax}`,
    `<=${DISPLAY_LIMITS.elements} elements`,
    `depth <=${DISPLAY_LIMITS.depth}`,
  ];
  for (const limit of expectedLimits) {
    assert.ok(displayTool.description.includes(limit), `the display tool description includes ${limit}`);
    assert.ok(AGENT_COMMAND_HELP.display.summary.includes(limit), `the display CLI summary includes ${limit}`);
  }
});
