import * as fsapi from "fs-extra";
import { execFile } from "node:child_process";
import { platform } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { promisify } from "node:util";
import * as vscode from "vscode";
import { type Disposable, l10n, LanguageStatusSeverity, type LogOutputChannel } from "vscode";
import { MessageType, ShowMessageNotification, State } from "vscode-languageclient";
import {
  LanguageClient,
  type LanguageClientOptions,
  RevealOutputChannelOn,
} from "vscode-languageclient/node";
import {
  BINARY_NAME,
  BUNDLED_EXECUTABLE,
  FIND_BINARY_SCRIPT_PATH,
  SERVER_SUBCOMMAND,
} from "./constants";
import { logger } from "./logger";
import { getInitializationOptions, type ExtensionSettings, type Version } from "./settings";
import { updateStatus } from "./status";
import { getDocumentSelector } from "./utilities";

// eslint-disable-next-line @typescript-eslint/no-require-imports
import which = require("which");
import {
  createTyMiddleware,
  FullDiagnosticOutputFeature,
  SupportedMarkdownHtmlFeature,
  TriggerParameterHintsFeature,
  type TyMiddleware,
} from "../client";
import type { FullDiagnosticProvider } from "./diagnostics";
import {
  checkInterpreterVersion,
  PythonEnvironmentDetails as PythonEnvironmentDetails,
  EnvironmentProvider,
} from "./python";

const execFileAsync = promisify(execFile);

/**
 * Check if shell mode is required for `execFile`.
 *
 * The conditions are:
 * - Windows OS
 * - File extension is `.cmd` or `.bat`
 */
export function execFileShellModeRequired(file: string) {
  file = file.toLowerCase();
  return platform() === "win32" && (file.endsWith(".cmd") || file.endsWith(".bat"));
}

/**
 * Run commands in the server's working directory so directory-sensitive shims
 * select the same environment during discovery, version checks, and startup.
 */
function executeFile(
  file: string,
  args: string[],
  cwd: string,
): Promise<{ stdout: string; stderr: string }> {
  const shell = execFileShellModeRequired(file);
  return execFileAsync(shell ? `"${file}"` : file, args, { shell, cwd });
}

export type BinaryResolution = {
  /** The path to the `ty` binary. */
  path: string;
  /** Whether resolving the `ty` binary depends on the active Python interpreter. */
  dependsOnActiveInterpreter: boolean;
};

/**
 * Finds the `ty` binary path and returns it.
 *
 * The strategy is as follows:
 * 1. If the 'path' setting is set, check each path in order. The first valid
 *    path is returned.
 * 2. If the 'importStrategy' setting is 'useBundled', return the bundled
 *    executable path.
 * 3. Execute a Python script that tries to locate the binary. This uses either
 *    the user-provided interpreter or the interpreter provided by the Python
 *    extension.
 * 4. If no interpreter is configured or selected, ask bundled ty to discover an
 *    executable for the workspace.
 * 5. If neither lookup returns a path, check the global environment
 *    which checks the PATH environment variable.
 * 6. If all else fails, return the bundled executable path.
 */
export async function findBinaryPath(
  settings: ExtensionSettings,
  environmentProvider: EnvironmentProvider | null,
  activeEnvironment: PythonEnvironmentDetails | null,
): Promise<BinaryResolution> {
  if (!vscode.workspace.isTrusted) {
    logger.info(
      `Workspace is not trusted; resolved bundled ty executable: '${BUNDLED_EXECUTABLE}'`,
    );
    return { path: BUNDLED_EXECUTABLE, dependsOnActiveInterpreter: false };
  }

  const cwd = settings.cwd.uri.fsPath;

  // 'path' setting takes priority over everything.
  if (settings.path.length > 0) {
    for (const configuredPath of settings.path) {
      const path = resolve(cwd, configuredPath);
      if (await fsapi.pathExists(path)) {
        logger.info(`Resolved ty executable from 'ty.path': '${path}'`);
        return { path, dependsOnActiveInterpreter: false };
      }
    }
    logger.warn(`Could not find a ty executable from 'ty.path': '${settings.path.join(", ")}'`);
  }

  if (settings.importStrategy === "useBundled") {
    logger.info(
      `Resolved bundled ty executable because 'ty.importStrategy' is set to 'useBundled': '${BUNDLED_EXECUTABLE}'`,
    );
    return { path: BUNDLED_EXECUTABLE, dependsOnActiveInterpreter: false };
  }

  // Otherwise, we'll call a Python script that tries to locate a binary.
  let tyBinaryPath: string | undefined;
  let dependsOnActiveInterpreter = false;

  const userSpecifiedInterpreterPath = settings.interpreter;
  let interpreter: PythonEnvironmentDetails | null = null;
  if (environmentProvider != null) {
    if (userSpecifiedInterpreterPath != null) {
      // The user configured a path to a Python interpreter, but we need to resolve it to a
      // a Python executable (and verify that it indeed exists).
      logger.info(
        `Resolving Python interpreter from 'ty.interpreter': '${userSpecifiedInterpreterPath}'`,
      );

      interpreter =
        (await environmentProvider.resolveInterpreter(userSpecifiedInterpreterPath)) ?? null;

      if (interpreter == null) {
        logger.warn(
          `'${userSpecifiedInterpreterPath}' (from 'ty.interpreter') doesn't point to a valid interpreter. Falling back to discovering the active Python environment.`,
        );
      }
    }

    if (interpreter == null) {
      // Use the Python interpreter from the active environment.
      logger.info(`Resolving active Python environment for workspace: '${settings.cwd.uri}'`);
      dependsOnActiveInterpreter = true;

      interpreter = activeEnvironment;

      if (interpreter == null) {
        logger.info("No active Python environment is selected.");
      }
    }
  } else if (userSpecifiedInterpreterPath != null) {
    logger.info(`Looking for ty using 'ty.interpreter': '${userSpecifiedInterpreterPath}'`);
    try {
      const executable = await resolvePythonExecutable(userSpecifiedInterpreterPath);
      logger.info(`Resolved Python executable for ty lookup: '${executable}'`);
      const { stdout } = await executeFile(executable, [FIND_BINARY_SCRIPT_PATH], cwd);
      tyBinaryPath = stdout.trim();
    } catch (err) {
      logger.warn(`Could not find ty using 'ty.interpreter': ${err}`);
    }
  }

  if (interpreter != null) {
    if (interpreter.executable == null) {
      logger.warn(
        `Resolved Python interpreter has no executable path: '${userSpecifiedInterpreterPath}'`,
      );
    } else {
      logger.info(`Resolved Python executable for ty lookup: '${interpreter.executable}'`);

      const isSupportedPythonVersion = checkInterpreterVersion(interpreter);

      if (isSupportedPythonVersion) {
        try {
          const { stdout } = await executeFile(
            interpreter.executable,
            [FIND_BINARY_SCRIPT_PATH],
            cwd,
          );
          tyBinaryPath = stdout.trim();
        } catch (err) {
          vscode.window
            .showErrorMessage(
              "Unexpected error while trying to find the ty binary. See the logs for more details.",
              "Show Logs",
            )
            .then((selection) => {
              if (selection) {
                logger.channel.show();
              }
            });
          logger.error(`Error while trying to find the ty binary: ${err}`);
        }
      } else if (isSupportedPythonVersion === false) {
        logger.warn(
          "Skipping lookup of the ty executable in the Python environment because the selected Python version is unsupported.",
        );
      }
    }
  }

  if (tyBinaryPath != null && tyBinaryPath.length > 0) {
    // First choice: the executable found by the script.
    logger.info(`Resolved ty executable from Python environment: '${tyBinaryPath}'`);
    return {
      path: tyBinaryPath,
      dependsOnActiveInterpreter,
    };
  }

  if (userSpecifiedInterpreterPath == null && activeEnvironment == null) {
    logger.info(`Looking for ty using bundled executable discovery in '${cwd}'`);

    try {
      const { stdout } = await executeFile(
        BUNDLED_EXECUTABLE,
        [SERVER_SUBCOMMAND, "--find-executable"],
        cwd,
      );
      const path = stdout.trim();
      if (path.length > 0) {
        logger.info(`Resolved ty executable using bundled executable discovery: '${path}'`);
        return { path, dependsOnActiveInterpreter };
      }
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === 1) {
        logger.info("Bundled ty executable discovery found no matching executable.");
      } else {
        logger.warn("Bundled ty executable discovery failed:", error);
      }
    }
  }

  // Next choice: the executable in the global environment.
  const globalPath = await which(BINARY_NAME, { nothrow: true });
  if (globalPath != null) {
    logger.info(`Resolved ty executable from PATH: '${globalPath}'`);
    return {
      path: globalPath,
      dependsOnActiveInterpreter,
    };
  }

  // Last choice: bundled executable.
  logger.info(`Resolved bundled ty executable: '${BUNDLED_EXECUTABLE}'`);
  return {
    path: BUNDLED_EXECUTABLE,
    dependsOnActiveInterpreter,
  };
}

async function resolvePythonExecutable(interpreterPath: string): Promise<string> {
  const stats = await fsapi.stat(interpreterPath).catch(() => undefined);
  if (stats?.isFile()) {
    return interpreterPath;
  }
  if (!stats?.isDirectory()) {
    throw new Error(`'${interpreterPath}' is not a file or directory.`);
  }

  // Match the Python extensions' native resolver, including MSYS2's bin layout on Windows.
  // https://github.com/microsoft/python-environment-tools/blob/4b7a780391ec7d447689a740be5073fbd8968a3d/crates/pet-python-utils/src/executable.rs#L49-L75
  const candidates =
    platform() === "win32"
      ? [
          "Scripts/python.exe",
          "Scripts/python3.exe",
          "bin/python.exe",
          "bin/python3.exe",
          "python.exe",
          "python3.exe",
        ]
      : ["bin/python", "bin/python3", "python", "python3"];

  for (const candidate of candidates) {
    const executable = join(interpreterPath, candidate);
    const stats = await fsapi.stat(executable).catch(() => undefined);
    if (stats?.isFile()) {
      return executable;
    }
  }

  throw new Error(`No Python executable found in '${interpreterPath}'.`);
}

async function createServer(
  settings: ExtensionSettings,
  serverId: string,
  serverName: string,
  outputChannel: LogOutputChannel,
  traceOutputChannel: LogOutputChannel,
  environmentProvider: EnvironmentProvider | null,
  middleware: TyMiddleware,
): Promise<ServerState> {
  const cwd = settings.cwd.uri.fsPath;
  const activeEnvironment =
    (await environmentProvider?.getActiveEnvironment(settings.cwd.uri)) ?? null;
  const binaryResolution = await findBinaryPath(settings, environmentProvider, activeEnvironment);
  const binaryPath = binaryResolution.path;
  const version = await getTyVersion(binaryPath, cwd);
  const initializationOptions = getInitializationOptions(serverId, version);
  logger.info(`Initialization options: ${JSON.stringify(initializationOptions, null, 4)}`);

  const serverArgs: string[] = [SERVER_SUBCOMMAND];
  logger.info(`ty language server command: '${[binaryPath, ...serverArgs].join(" ")}'`);

  const serverOptions = {
    command: binaryPath,
    args: serverArgs,
    options: { cwd, env: process.env },
  };

  const clientOptions: LanguageClientOptions = {
    // Register the server for python documents
    documentSelector: getDocumentSelector(),
    outputChannel,
    traceOutputChannel,
    // ty sends LSP messages on stdout, which the client reads directly. The API requires
    // both callbacks, but for this transport only stderr is forwarded to the channel.
    stdioOptions: { stdout: forwardServerOutput, stderr: forwardServerOutput },
    revealOutputChannelOn: RevealOutputChannelOn.Never,
    initializationOptions,
    markdown: { supportHtml: true },
    middleware,
  };

  const client = new LanguageClient(serverId, serverName, serverOptions, clientOptions);
  client.registerFeature(new FullDiagnosticOutputFeature());
  client.registerFeature(new SupportedMarkdownHtmlFeature());
  client.registerFeature(new TriggerParameterHintsFeature());

  return {
    client,
    binaryResolution,
    middleware,
  };
}

function forwardServerOutput(input: Readable, outputChannel: LogOutputChannel): void {
  createInterface({ input, crlfDelay: Infinity, terminal: false, historySize: 0 }).on(
    "line",
    (line) => outputChannel.appendLine(line),
  );
}

/** Get the version before initialization, when startup-only options must be filtered. */
async function getTyVersion(executable: string, cwd: string): Promise<Version | null> {
  try {
    const { stdout } = await executeFile(executable, ["--version"], cwd);
    const version = stdout.trim().split(" ")[1];
    // Development builds can report a Ruff tag, which is not a ty version.
    if (version != null && !version.startsWith("ruff/")) {
      const [major, minor, patch] = version.split(".").map((part) => parseInt(part, 10));
      if (!isNaN(major) && !isNaN(minor) && !isNaN(patch)) {
        return { major, minor, patch };
      }
    }
    logger.warn(`Could not parse ty version: ${stdout.trim()}`);
  } catch (error) {
    logger.warn(`Could not determine ty version: ${error}`);
  }
  return null;
}

export type ServerState = {
  client: LanguageClient;
  binaryResolution: BinaryResolution;
  middleware: TyMiddleware;
};

let _disposables: Disposable[] = [];

export async function startServer(
  settings: ExtensionSettings,
  serverId: string,
  serverName: string,
  outputChannel: LogOutputChannel,
  traceOutputChannel: LogOutputChannel,
  environmentProvider: EnvironmentProvider | null,
  fullDiagnosticProvider: FullDiagnosticProvider,
): Promise<ServerState | null> {
  updateStatus(undefined, LanguageStatusSeverity.Information, true);

  const middleware = createTyMiddleware(environmentProvider, fullDiagnosticProvider);

  const server = await createServer(
    settings,
    serverId,
    serverName,
    outputChannel,
    traceOutputChannel,
    environmentProvider,
    middleware,
  );
  const newLSClient = server.client;
  logger.info("Starting ty language server.");

  _disposables.push(
    newLSClient.onDidChangeState((e) => {
      switch (e.newState) {
        case State.Stopped:
          logger.debug("Server State: Stopped");
          break;
        case State.Starting:
          logger.debug("Server State: Starting");
          break;
        case State.Running:
          logger.debug("Server State: Running");
          let version = newLSClient?.initializeResult?.serverInfo?.version;
          updateStatus(undefined, LanguageStatusSeverity.Information, false, version);

          if (version != null) {
            logger.info(`ty language server version: ${version}`);
            const plusIndex = version.indexOf("+");

            // 0.14.10+96 (8cca7bb69 2025-12-27)
            if (plusIndex !== -1) {
              version = version.substring(0, plusIndex);
            }

            // ruff/0.14.10+96 (8cca7bb69 2025-12-27)
            if (version.startsWith("ruff/")) {
              // Ruff tag, version is meaningless
            } else {
              const [major, minor, patch] = version?.split(".") ?? [];

              const majorInt = parseInt(major);
              const minorInt = parseInt(minor);
              const patchInt = parseInt(patch);

              if (!isNaN(majorInt) && !isNaN(minorInt) && !isNaN(patchInt)) {
                middleware.setServerVersion(majorInt, minorInt, patchInt);
              } else {
                logger.info(
                  `Could not parse ty language server version: ${major}.${minor}.${patch}`,
                );
              }
            }
          }

          break;
      }
    }),

    newLSClient.onNotification(ShowMessageNotification.type, (params) => {
      const showMessageMethod =
        params.type === MessageType.Error
          ? vscode.window.showErrorMessage
          : params.type === MessageType.Warning
            ? vscode.window.showWarningMessage
            : vscode.window.showInformationMessage;
      showMessageMethod(params.message, "Show Logs").then((selection) => {
        if (selection) {
          outputChannel.show();
        }
      });
    }),
  );

  try {
    await newLSClient.start();
  } catch (ex) {
    updateStatus(l10n.t("Server failed to start."), LanguageStatusSeverity.Error);
    logger.error(`Failed to start ty language server: ${ex}`);
    dispose();
    return null;
  }

  return server;
}

export async function stopServer(lsClient: LanguageClient): Promise<void> {
  logger.info("Stopping ty language server.");
  try {
    await lsClient.stop();
  } catch (error) {
    // If ty takes too long to reply to the shutdown request, stop() rejects
    // but the client still enters State.Stopped. Rethrowing in that case
    // would abort the restart and leave the editor without a working client.
    if (lsClient.state !== State.Stopped) {
      throw error;
    }
  }
  dispose();
}

function dispose(): void {
  for (const disposable of _disposables) {
    disposable.dispose();
  }
  _disposables = [];
}
