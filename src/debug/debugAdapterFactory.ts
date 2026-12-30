import vscode = require("vscode");
import { ObjectScriptDebugSession } from "./debugSession";

export class ObjectScriptDebugAdapterDescriptorFactory implements vscode.DebugAdapterDescriptorFactory {
  public createDebugAdapterDescriptor(
    session: vscode.DebugSession,
    executable: vscode.DebugAdapterExecutable | undefined
  ): vscode.ProviderResult<vscode.DebugAdapterDescriptor> {
    const debugSession = new ObjectScriptDebugSession();

    // pickProcess may have added a suffix to inform us which folder's connection it used
    const workspaceFolderIndex = (session.configuration.processId as string)?.split("@")[1];
    const workspaceFolderUri = workspaceFolderIndex
      ? vscode.workspace.workspaceFolders![parseInt(workspaceFolderIndex)]?.uri
      : undefined;
    debugSession.setupAPI(workspaceFolderUri);

    // Every debug session gets its own adapter, so it uses its own folder's connection and namespace
    return new vscode.DebugAdapterInlineImplementation(debugSession);
  }
}
