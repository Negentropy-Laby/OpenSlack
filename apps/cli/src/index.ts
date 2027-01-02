#!/usr/bin/env node
import { Command, CommanderError } from 'commander';
import { WorkflowRunReadError, renderWorkflowRunReadError } from '@openslack/workflows';
import { workspaceCommands } from './commands/workspace.js';
import { selfCommands } from './commands/self.js';
import { agentCommands } from './commands/agent.js';
import { agentRuntimeCommands } from './commands/agent-runtime.js';
import { deliveryCommands } from './commands/delivery.js';
import { initCommand } from './commands/init.js';
import { taskCommands } from './commands/task.js';
import { githubCommands } from './commands/github.js';
import { operatorCommands } from './commands/operator.js';
import { buildAskCommand } from './commands/operator.js';
import { prCommands } from './commands/pr.js';
import { setupCommands } from './commands/setup.js';
import { statusCommands } from './commands/status.js';
import { doctorCommands } from './commands/doctor.js';
import { governanceCommands } from './commands/governance.js';
import { chatCommands } from './commands/chat.js';
import { collaborationCommands } from './commands/collaboration.js';
import { conversationCommands } from './commands/conversation.js';
import { guideCommands } from './commands/guide.js';
import { tuiCommands } from './commands/tui.js';
import { versionCommand } from './commands/version.js';
import { mcpCommands } from './commands/mcp.js';
import { graphCommands } from './commands/graph.js';
import {
  createOpenSlackCliContext,
  createWorkspacePluginOpenSlackCliContext,
  isHostRuntimeBootstrapError,
  isHostRuntimeSelectionError,
  resolveCliHostRuntimeMode,
} from './boot/context.js';
import { PLUGIN_ACTION_WORKSPACE_LOAD_FAILED } from './boot/plugin-action-runner.js';
import { getBuildInfo } from './release/build-info.js';
import { findWorkspaceRoot, resolveWorkspaceContext } from '@openslack/workspace';
import { assertLocalStateCompatibility, LocalStateCompatibilityError } from '@openslack/runtime';

const buildInfo = getBuildInfo();
const contextOptions = {
  workspaceRoot: findWorkspaceRoot() ?? process.cwd(),
  openslackVersion: buildInfo.version,
};
// The proof route needs its locked workspace manifests before Commander can
// invoke the command, so dispatch is deliberately exact and fail-safe here:
// alternate argv shapes fall back to the sealed no-load context. Commander (or
// a future async command-context hook) should eventually own this selection.
const pluginRunArguments = process.argv.slice(5);
const workspacePluginRunRequested =
  process.argv[2] === 'self' &&
  process.argv[3] === 'plugin' &&
  process.argv[4] === 'run' &&
  pluginRunArguments.length === 2 &&
  pluginRunArguments.every((argument) => !argument.startsWith('-'));
let applicationContext;
if (workspacePluginRunRequested) {
  try {
    applicationContext = await createWorkspacePluginOpenSlackCliContext({
      ...contextOptions,
      hostRuntime: resolveCliHostRuntimeMode({}, process.env),
    });
  } catch (error) {
    if (isHostRuntimeSelectionError(error)) {
      console.error('OPENSLACK_HOST_RUNTIME_INVALID: expected off or cordis.');
      process.exit(1);
    }
    if (isHostRuntimeBootstrapError(error)) {
      console.error(
        'HOST_RUNTIME_BOOTSTRAP_FAILED: trusted host runtime could not be initialized.',
      );
      process.exit(1);
    }
    // Loader findings may contain local paths or untrusted manifest details.
    console.error(`Plugin action failed: ${PLUGIN_ACTION_WORKSPACE_LOAD_FAILED}.`);
    process.exit(1);
  }
} else {
  try {
    applicationContext = createOpenSlackCliContext({
      ...contextOptions,
      hostRuntime: resolveCliHostRuntimeMode({}, process.env),
    });
  } catch (error) {
    if (isHostRuntimeSelectionError(error)) {
      console.error('OPENSLACK_HOST_RUNTIME_INVALID: expected off or cordis.');
      process.exit(1);
    }
    if (isHostRuntimeBootstrapError(error)) {
      console.error(
        'HOST_RUNTIME_BOOTSTRAP_FAILED: trusted host runtime could not be initialized.',
      );
      process.exit(1);
    }
    throw error;
  }
}
try {
  await applicationContext.initializeHostModules?.();
} catch {
  console.error('HOST_MODULE_BOOTSTRAP_FAILED: host-module initialization failed.');
  await disposeApplicationContext(applicationContext);
  process.exit(1);
}
const program = new Command();

program
  .name('openslack')
  .description('OpenSlack — Agent Company OS CLI')
  .version(buildInfo.version);

// Top-level ask alias (reuses operator ask directly)
program.addCommand(buildAskCommand(applicationContext.operator));
program.addCommand(versionCommand());

// Command groups
program.addCommand(workspaceCommands());
program.addCommand(
  selfCommands(applicationContext.pluginActions, {
    ...contextOptions,
    workingDirectory: process.cwd(),
  }),
);
program.addCommand(agentCommands());
program.addCommand(agentRuntimeCommands());
program.addCommand(initCommand());
program.addCommand(deliveryCommands());
program.addCommand(taskCommands());
program.addCommand(githubCommands());
program.addCommand(prCommands());
program.addCommand(operatorCommands(applicationContext.operator));
program.addCommand(statusCommands());
program.addCommand(
  doctorCommands({ llmProviderRegistry: applicationContext.operator.llmProviderRegistry }),
);
program.addCommand(governanceCommands());
program.addCommand(
  setupCommands({ llmProviderRegistry: applicationContext.operator.llmProviderRegistry }),
);
program.addCommand(chatCommands(applicationContext.operator));
program.addCommand(
  collaborationCommands(applicationContext.hostModules, applicationContext.consumeHostModules),
);
program.addCommand(conversationCommands());
program.addCommand(guideCommands());
program.addCommand(
  tuiCommands(
    applicationContext.operator,
    applicationContext.hostModules,
    applicationContext.consumeHostModules,
  ),
);
program.addCommand(
  mcpCommands({
    workspaceRoot: applicationContext.workspaceRoot,
    operator: applicationContext.operator,
  }),
);
program.addCommand(graphCommands({ workspaceRoot: applicationContext.workspaceRoot }));

if (enforceStartupStateCompatibility(process.argv)) {
  program.exitOverride();
  try {
    await program.parseAsync(process.argv);
  } catch (error: unknown) {
    if (error instanceof CommanderError) {
      process.exitCode = error.exitCode;
    } else {
      console.error(
        error instanceof WorkflowRunReadError
          ? renderWorkflowRunReadError(error)
          : error instanceof Error
            ? error.message
            : 'Command failed.',
      );
      process.exitCode = 1;
    }
  } finally {
    await disposeApplicationContext(applicationContext);
  }
} else {
  await disposeApplicationContext(applicationContext);
}

async function disposeApplicationContext(context: {
  readonly disposeHostRuntime?: () => Promise<void>;
}): Promise<void> {
  try {
    await context.disposeHostRuntime?.();
  } catch {
    console.error('HOST_RUNTIME_DISPOSAL_FAILED: trusted host runtime cleanup failed.');
    process.exitCode = 1;
  }
}

function enforceStartupStateCompatibility(argv: string[]): boolean {
  const topLevel = argv[2];
  if (
    topLevel === undefined ||
    topLevel === 'version' ||
    topLevel === 'init' ||
    topLevel === '--version' ||
    topLevel === '-V' ||
    topLevel === '--help' ||
    topLevel === '-h' ||
    (topLevel === 'setup' && (argv[3] === 'state' || argv[3] === 'migrate-state'))
  ) {
    return true;
  }
  const root = findWorkspaceRoot();
  if (!root) return true;
  const context = resolveWorkspaceContext({ workspaceRoot: root });
  try {
    assertLocalStateCompatibility(context.localStateRoot);
    return true;
  } catch (error) {
    console.error(
      error instanceof Error
        ? error.message
        : 'Local OpenSlack state is incompatible; unsafe continuation was refused.',
    );
    if (error instanceof LocalStateCompatibilityError) {
      for (const check of error.report.checks.filter((item) => item.status === 'incompatible')) {
        console.error(`- ${check.file}: ${check.detail}`);
      }
    }
    console.error('Run openslack setup state for a read-only diagnosis.');
    process.exitCode = 1;
    return false;
  }
}
